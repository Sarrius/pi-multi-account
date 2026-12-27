import { createHash } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isSystemUpdate, type RecoveryProjectionSession } from "./recovery-session.ts";

/** Native supported hosts consume these fields synchronously after ALL before-
 * compaction handlers settle and immediately before appendCompaction. Accessors
 * are a final public-result fence, not a hook exception (which Pi would swallow).
 * Native lifecycle tests must keep proving this ordering on supported hosts. */
export function guardRecoveryCommit<T extends Record<string, unknown>>(value: T, isCurrent: () => boolean): T {
	const result = {} as T;
	for (const key of Object.keys(value)) Object.defineProperty(result, key, { enumerable: true, get() {
		if (!isCurrent()) throw new Error("recovery:stale_commit");
		return value[key];
	} });
	return Object.freeze(result);
}

export function recoveryProjectionKey(session: RecoveryProjectionSession): string {
	if (!session.buildSessionProjection) throw new Error("recovery_source:projection_unsupported");
	return JSON.stringify([session.getSessionId(), session.getSessionFile?.(),
		session.buildSessionProjection().entries.filter(e => e.messages.length).map(e => e.sourceEntry.id),
		session.getBranch().filter(e => (e.type as string) === "context_edit").map(e => e.id)]);
}
export function recoveryOutputTokenLimit(model: { maxTokens?: number; contextWindow?: number }): number {
	const output = Number.isSafeInteger(model.maxTokens) && model.maxTokens! > 0 ? model.maxTokens! : 16384;
	const window = Number.isSafeInteger(model.contextWindow) && model.contextWindow! > 0 ? model.contextWindow! : 40960;
	// Reserve substantial room for source input, transport framing and internal reasoning.
	return Math.max(1, Math.min(output, 32768, Math.floor(window * 0.4)));
}

type Route = { provider: string; id: string };
export const stopType = "multi-account:summary-stop:v1";
// A veto hint only. Require the actual adjacent cancellation on the current
// public projection. A stop outside an agent response has no adjacent aborted
// assistant; it needs a distinct local receipt. Neither clears the flight.
export function hasLocalAbort(session: RecoveryProjectionSession, flightId: string, model: Route & { api: string }): boolean {
	const entries = session.buildSessionProjection?.().entries;
	if (!entries) return false;
	const index = entries.findIndex(e => e.sourceEntry.id === flightId && e.sourceEntry.type === "custom");
	if (index < 0) return false;
	const adjacent = entries[index + 1];
	if (adjacent?.sourceEntry.type === "custom") {
		type Note = { id: string; parentId?: string; customType?: string; data?: Record<string, unknown> };
		const flight: Note = entries[index].sourceEntry, stop: Note = adjacent.sourceEntry;
		return flight.customType === "multi-account:summary-flight:v1" && flight.data?.route === delayRoute(model) &&
			Object.keys(flight.data).length === 1 && adjacent.messages.length === 0 && stop.customType === stopType &&
			typeof stop.id === "string" && !!stop.id && stop.id !== flightId && stop.parentId === flightId &&
			stop.data?.attempt === flightId && Object.keys(stop.data).length === 1;
	}
	// Pi can insert the system update before saving the assistant stop.
	for (let i = index + 1; i <= index + 2; ++i) {
		const entry = entries[i];
		if (!entry || entry.sourceEntry.type !== "message" || !("parentId" in entry.sourceEntry) ||
			entry.sourceEntry.parentId !== entries[i - 1].sourceEntry.id || entry.messages.length !== 1) return false;
		const m = entry.messages[0];
		if (isSystemUpdate(m)) continue;
		return m.role === "assistant" && m.stopReason === "aborted" && !m.responseId && m.usage?.totalTokens === 0 &&
			m.model === model.id && m.provider === model.provider && m.api === model.api;
	}
	return false;
}
const keepType = "multi-account:summary-keep:v1";
export const summaryStopped = "Request not sent: the required summary failed. Original history retained.";
const blockedByHost = "Request not sent: compaction did not free enough room. Your instruction and history remain in this session. Use /compact or select an available model.";
function localFailure(m: AssistantMessage, model: Route) {
	return m.stopReason === "error" && m.provider === model.provider && m.model === model.id &&
		!m.responseId && m.usage?.totalTokens === 0 && (m.errorMessage === summaryStopped || m.errorMessage === blockedByHost);
}
type ServiceDelay = { route: string; until: number; firstKeptEntryId: string };
export const delayType = "multi-account:summary-delay:v1";
// The same named route must wait even if its credentials have been refreshed.
// No credential, account identity, provider response or message is an input.
export const delayRoute = (model: Route) => createHash("sha256").update(JSON.stringify([model.provider, model.id])).digest("hex");
export function validDelay(data: unknown): data is ServiceDelay {
	const d = data as ServiceDelay;
	return !!d && typeof d === "object" && !Array.isArray(d) && Object.keys(d).length === 3 &&
		typeof d.route === "string" && /^[0-9a-f]{64}$/.test(d.route) &&
		Number.isSafeInteger(d.until) && d.until > 0 && typeof d.firstKeptEntryId === "string" && !!d.firstKeptEntryId;
}

// More user input or an omitted failed attempt does not repair a rejected summary.
// Pause automatic retries per summarizer for this session until a successful commit,
// explicit /compact, or a different summarizer. An explicit manual retry bypasses this gate.
export class RecoveryRetryGate {
	private readonly failedKeys = new Set<string>();
	// Never try a second journal write to remember why a write failed.
	// The last local pre-dispatch failure can still help a manual repair
	// in this process, on this branch only. This does not lift any veto.
	private local?: { key: string; anchor: string; firstKeptEntryId: string };
	rememberBoundary(session: RecoveryProjectionSession, model: Route, firstKeptEntryId: string): void {
		const anchor = session.getLeafId();
		if (anchor && firstKeptEntryId) this.local = { key: this.key(session, model), anchor, firstKeptEntryId };
	}
	// Pi is already committing the local error. Attach only a cut hint to
	// that message, without retrying the failed custom append. This is not
	// a report of dispatch or a retry decision. The caller checks run identity.
	annotateLocalStop(session: RecoveryProjectionSession, model: Route, m: AssistantMessage) {
		const hint = this.local;
		if (!hint || hint.key !== this.key(session, model) || !localFailure(m, model) ||
			this.priorBoundary(session, model) !== hint.firstKeptEntryId || m.diagnostics?.some(d => d.type === keepType)) return;
		const note = { type: keepType, timestamp: m.timestamp, details: { firstKeptEntryId: hint.firstKeptEntryId } };
		return { ...m, diagnostics: [...(m.diagnostics ?? []), note] };
	}
	// Only a completely refused operation gets a finite delay. Keep the live
	// monotonic veto even if publishing fails. A published veto belongs to its
	// branch, not to a session-wide cache that survives a tree change.
	private readonly unpublished = new Map<string, number>();
	defer(session: RecoveryProjectionSession, model: Route, until: number, firstKeptEntryId: string,
		append: (type: string, data: ServiceDelay) => void): void {
		const key = this.key(session, model);
		const due = Math.max(this.unpublished.get(key) ?? 0, until, performance.now() + 60_000);
		this.unpublished.set(key, due);
		// Anchor the monotonic deadline to this process's fixed time origin.
		// Across process starts this assumes a trustworthy system clock.
		const record = { route: delayRoute(model), until: Math.ceil(performance.timeOrigin + due), firstKeptEntryId };
		const parent = session.getLeafId();
		if (parent && validDelay(record)) {
			try {
				append(delayType, { ...record });
				const leaf = session.getBranch().at(-1);
				if (leaf?.type === "custom" && leaf.customType === delayType && leaf.id && leaf.id !== parent &&
					leaf.parentId === parent && leaf.id === session.getLeafId() && validDelay(leaf.data) &&
					leaf.data.route === record.route && leaf.data.until === record.until && leaf.data.firstKeptEntryId === firstKeptEntryId) {
					this.unpublished.delete(key);
					return;
				}
			} catch { /* report only the fixed diagnostic below */ }
		}
		throw new Error("recovery:service_pause_unconfirmed");
	}
	private delay(session: RecoveryProjectionSession, model: Route) {
		let until = this.unpublished.get(this.key(session, model)) ?? 0;
		let firstKeptEntryId: string | undefined, route: string | undefined;
		for (const e of session.getBranch()) {
			// Another cut retires the boundary hint, not an outstanding server delay.
			if (e.type === "compaction") firstKeptEntryId = undefined;
			if (e.type !== "custom" || e.customType !== delayType) continue;
			if (!validDelay(e.data)) throw new Error("recovery:service_pause_invalid");
			if (e.data.route !== (route ??= delayRoute(model))) continue;
			until = Math.max(until, e.data.until - performance.timeOrigin);
			firstKeptEntryId = e.data.firstKeptEntryId;
		}
		return { deferred: until > performance.now(), firstKeptEntryId };
	}
	deferred(session: RecoveryProjectionSession, model: Route): boolean {
		return this.delay(session, model).deferred;
	}
	priorBoundary(session: RecoveryProjectionSession, model: Route, errorEntryId?: string): string | undefined {
		const item = this.delay(session, model);
		if (item.deferred) return;
		const hint = this.local;
		if (hint && hint.key === this.key(session, model)) {
			const branch = session.getBranch();
			const from = branch.findIndex(e => e.id === hint.firstKeptEntryId);
			if (from >= 0 && branch.findIndex(e => e.id === hint.anchor) >= from &&
				!branch.slice(from).some(e => e.type === "compaction")) return hint.firstKeptEntryId;
		}
		if (item.firstKeptEntryId || !errorEntryId) return item.firstKeptEntryId;
		// Only inspect the *current projected* split, never an omitted or
		// replaced error in the raw journal. keepPendingTogether still has
		// to match the whole prefix and pass ordinary size admission.
		const entries = session.buildSessionProjection?.().entries;
		if (!entries) return;
		const to = entries.findIndex(e => e.sourceEntry.id === errorEntryId);
		const entry = entries[to], m = entry?.messages[0];
		if (to < 1 || entry.sourceEntry.type !== "message" || entry.messages.length !== 1 ||
			m?.role !== "assistant" || !localFailure(m, model)) return;
		const notes = m.diagnostics?.filter(d => d.type === keepType);
		if (notes?.length !== 1 || notes[0].timestamp !== m.timestamp) return;
		const details = notes[0].details, id = details?.firstKeptEntryId;
		if (!details || Object.keys(details).length !== 1 || typeof id !== "string" || !id) return;
		const from = entries.findIndex(e => e.sourceEntry.id === id);
		if (from >= 0 && from < to && !entries.slice(from).some(e => e.sourceEntry.type === "compaction")) return id;
	}
	private key(session: RecoveryProjectionSession, model: { provider: string; id: string }): string {
		return JSON.stringify([session.getSessionId(), session.getSessionFile?.(), model.provider, model.id]);
	}
	paused(session: RecoveryProjectionSession, model: { provider: string; id: string }): boolean {
		return this.failedKeys.has(this.key(session, model));
	}
	fail(session: RecoveryProjectionSession, model: { provider: string; id: string }): void {
		this.failedKeys.add(this.key(session, model));
	}
	clear(): void {
		this.local = undefined;
		this.failedKeys.clear();
		this.unpublished.clear();
	}
}
