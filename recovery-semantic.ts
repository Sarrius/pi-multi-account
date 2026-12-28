import * as zlib from "node:zlib";
import { setTimeout as sleep } from "node:timers/promises";
import * as pi from "@earendil-works/pi-coding-agent";
import * as ai from "@earendil-works/pi-ai";
import { PAYLOAD_ADMISSION } from "./provider-payload-stream.ts";
import { compactionAccessFailure } from "./compaction-summary.ts";
import { RECOVERY_DETAIL, type createRecoveryArchives } from "./recovery-archive.ts";
import { recoveryOutputTokenLimit } from "./recovery-guard.ts";
import { recoveryRouteKey } from "./recovery-handoff.ts";
import { isSystemUpdate, projectedSystem, type RecoveryProjectionSession } from "./recovery-session.ts";
import { destinationBudget, estimateRecoveryTokens, fitsDestination, planDestination, type DestinationSettings, type RecoveryModel } from "./recovery-window.ts";

type Preparation = Parameters<typeof pi.compact>[0];
type Messages = Preparation["messagesToSummarize"];
type Model = Parameters<typeof pi.compact>[1];
type Usage = NonNullable<Awaited<ReturnType<typeof pi.compact>>["usage"]>;
type Archives = ReturnType<typeof createRecoveryArchives>;
const localKey = "multiAccountLocalV1";
export const semanticKey = "multiAccountPiSummaryV1";

// The native preparation has two independent requests, not one model turn
// containing the foreground system, tools, usage records and full tool output.
// Old Pi serializers include thinking in their summaries. Filter the summary
// copy before both estimation and generation, never the replay or the journal.
function summaryInput(messages: Messages): Messages {
	return messages.map(m => m.role === "assistant" && m.content.some(b => b.type === "thinking")
		? { ...m, content: m.content.filter(b => b.type !== "thinking") } : m);
}
const serialize = (messages: Messages) => pi.serializeConversation(pi.convertToLlm(messages));
function size(text: string) {
	const encoded = JSON.stringify(text);
	return { tokens: estimateRecoveryTokens(encoded), bytes: Buffer.byteLength(encoded) };
}
function requestSize(messages: Messages, previous?: string, focus?: string) {
	return size([serialize(summaryInput(messages)), previous, focus].join("\n"));
}
export function summaryShape(p: Preparation, focus?: string) {
	const prefix = p.isSplitTurn && p.turnPrefixMessages.length > 0;
	// On an otherwise empty split, stock Pi would keep the previous summary
	// verbatim; a large one can itself exhaust the next window. Use Pi's
	// previous-summary update, including both in the route estimate.
	if (prefix && !p.messagesToSummarize.length && p.previousSummary)
		return [requestSize(p.turnPrefixMessages, p.previousSummary, focus)];
	return [
		...(!prefix || p.messagesToSummarize.length ? [requestSize(p.messagesToSummarize, p.previousSummary, focus)] : []),
		...(prefix ? [requestSize(p.turnPrefixMessages, undefined, focus)] : []),
	];
}
export function summaryFits(shape: ReturnType<typeof summaryShape>, model: RecoveryModel,
	output = recoveryOutputTokenLimit(model), scale = 1) {
	if (!model.contextWindow || model.contextWindow < 8192) return false;
	const budget = destinationBudget(model, 0, output);
	// Slack for Pi's summary instructions and provider wrapper. Routed calls
	// check the actual native request again, including provider-specific caps.
	return shape.every(s => s.tokens + 2048 <= budget.inputTokens * scale && s.bytes + 6144 <= budget.requestBytes * scale);
}

// A fitting automatic checkpoint can use Pi's native whole-history update
// rather than two serial completions. Only change the synthesis input; Pi's
// original retained boundary, previous summary and file inventory survive.
export function joinedThreshold(p: Preparation, model: RecoveryModel) {
	if (!p.isSplitTurn || !p.messagesToSummarize.length || !p.turnPrefixMessages.length) return;
	const focus = "This checkpoint ends inside an unfinished turn. Preserve the latest user request and corrections, " +
		"completed actions, pending results and uncertainties. End with a separate **Turn Context (split turn):** section " +
		"covering the unfinished turn, its progress and what remains. Do not continue the task.";
	const preparation = { ...p, isSplitTurn: false, turnPrefixMessages: [],
		messagesToSummarize: [...p.messagesToSummarize, ...p.turnPrefixMessages] };
	if (summaryFits(summaryShape(preparation, focus), model)) return { preparation, focus };
}

// Reduce from the actual refused request, not the advertised window or
// the unrelated (often tiny) prefix of a split turn.
export function smallerBatchScale(rejectedTokens: number, model: RecoveryModel) {
	const budget = destinationBudget(model, 0, recoveryOutputTokenLimit(model));
	return Math.min(0.5, rejectedTokens * 0.6 / Math.max(1, budget.inputTokens));
}

export function hasLocalIndex(branch: readonly any[]) {
	return [...branch].reverse().find(e => e.type === "compaction")?.details?.[localKey] === true;
}

/** An earlier index is NOT a previous semantic summary. Re-project only the
 * verified active branch, without those cuts, up to Pi's current cut point.
 * Never parse quoted rows as owner messages, replay tools or edit the journal. */
export function restoreIndexedHistory(p: Preparation, branch: readonly any[], archives: Archives): Preparation {
	if (!hasLocalIndex(branch)) return p;
	let lastReal = branch.length - 1;
	while (lastReal >= 0 && (branch[lastReal].type !== "compaction" || branch[lastReal].details?.[localKey])) lastReal--;
	const original = branch.filter((e, i) => {
		if (i <= lastReal || e.type !== "compaction" || !e.details?.[localKey]) return true;
		const descriptor = e.details[RECOVERY_DETAIL];
		if (e.fromHook !== true || !descriptor?.archiveId || JSON.parse(e.summary).archive !== descriptor.archiveId)
			throw new Error("recovery:unverified_index");
		archives.verify(descriptor.archiveId);
		return false;
	});
	// Projection follows parent IDs, not just array order. Bridge only the
	// removed index records in memory. Do not mutate a single session entry.
	const connected = original.map((entry, i) => i && entry.parentId !== original[i - 1].id ?
		{ ...entry, parentId: original[i - 1].id } : entry);
	const projection = (pi as any).buildSessionProjection(connected);
	const cut = projection.entries.findIndex((e: any) => e.sourceEntry.id === p.firstKeptEntryId);
	if (cut < 0) throw new Error("recovery:missing_boundary");
	const history: Messages = projection.entries.slice(0, cut).flatMap((e: any) => e.sourceEntry.type === "compaction" ? [] :
		e.messages.filter((m: any) => m.role !== "system"));
	const prefixSize = p.isSplitTurn ? p.turnPrefixMessages.length : 0;
	if (prefixSize && serialize(history.slice(-prefixSize)) !== serialize(p.turnPrefixMessages))
		throw new Error("recovery:changed_boundary");
	return { ...p, messagesToSummarize: history.slice(0, history.length - prefixSize), previousSummary: branch[lastReal]?.summary };
}

// A focused manual repair already passed the unresolved-attempt gate.
// The marker identifies a position, not an authorization or a raw cut.
// After an omitted error and a new correction stock Pi can put the entire
// tool exchange in *history*, with only the correction in the prefix.
function retainRepairTurn(p: Preparation, session: RecoveryProjectionSession, marker: string): Preparation | undefined {
	if (!p.isSplitTurn || !p.turnPrefixMessages.length || !session.buildSessionProjection) return;
	const { entries } = session.buildSessionProjection();
	const stamp = entries.findIndex(e => e.sourceEntry.id === marker && e.sourceEntry.type === "custom");
	const cut = entries.findIndex(e => e.sourceEntry.id === p.firstKeptEntryId);
	if (stamp <= 0 || cut <= stamp || entries[cut].sourceEntry.type !== "message" ||
		!entries[cut].messages.every(m => m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted"))) return;
	let start = stamp - 1;
	while (start >= 0 && !entries[start].messages.some(m => m.role === "user" || m.role === "custom")) start--;
	if (start < 0 || entries.slice(start, cut).some(e => e.sourceEntry.type === "compaction")) return;
	const changes = entries.slice(stamp, cut).flatMap(e => e.messages.filter(m => !isSystemUpdate(m)));
	if (changes.some(m => m.role !== "user")) return;
	const turn = entries.slice(start, stamp).flatMap(e => e.messages.filter(m => !isSystemUpdate(m)));
	if (turn.at(-1)?.role !== "toolResult" || (turn[0]?.role === "custom" && entries[start].sourceEntry.type !== "custom_message")) return;
	// Only intact batches from the current projection. Do not recover a
	// missing call/result from the underlying journal or summary text.
	const pending = new Set<string>();
	for (const m of turn.slice(1)) {
		if (m.role === "toolResult") {
			if (!pending.delete(m.toolCallId)) return;
		} else {
			if (pending.size || m.role !== "assistant" || m.stopReason !== "toolUse") return;
			for (const b of m.content) if (b.type === "toolCall") {
				if (!b.id || pending.has(b.id)) return;
				pending.add(b.id);
			}
			if (!pending.size) return;
		}
	}
	const messages = [...p.messagesToSummarize, ...p.turnPrefixMessages];
	const n = messages.length - turn.length - changes.length;
	if (pending.size || n < 1 || n > p.messagesToSummarize.length ||
		JSON.stringify(messages.slice(n)) !== JSON.stringify([...turn, ...changes])) return;
	return { ...p, messagesToSummarize: messages.slice(0, n), firstKeptEntryId: entries[start].sourceEntry.id,
		isSplitTurn: false, turnPrefixMessages: [] };
}

/** A failed request can leave consecutive user messages straddling the
 * cut (e.g. "cancel payment", "continue"). Keep this run together. Never
 * move earlier tool batches or invent an extra copy of the instruction. */
export function keepPendingTogether(p: Preparation, session: any, priorBoundary?: string, repairAttempt?: string): Preparation {
	// A not-sent assistant error can move Pi's next boundary past the very
	// receipt we still need. Retain it instead of feeding a truncated result
	// to the prefix summarizer. A saved ID is only a hint: reconstruct from
	// the *current* projection and still run the normal retained-size planner.
	if (repairAttempt) {
		const retained = retainRepairTurn(p, session, repairAttempt);
		if (retained) p = retained;
		else if (!priorBoundary) return p;
	}
	const startRole = p.turnPrefixMessages[0]?.role;
	if (priorBoundary && p.isSplitTurn && p.messagesToSummarize.length && (startRole === "user" || startRole === "custom") &&
		p.turnPrefixMessages.at(-1)?.role === "toolResult") {
		const entries = session.buildSessionProjection().entries;
		const from = entries.findIndex((e: any) => e.sourceEntry.id === priorBoundary);
		const to = entries.findIndex((e: any) => e.sourceEntry.id === p.firstKeptEntryId);
		if (from >= 0 && to > from) {
			// Stock can put a custom turn start *after* the owner's input.
			// The saved cut then points at the call, not the start. Include
			// its adjacent custom entry only on an exact whole-prefix match.
			const call = p.turnPrefixMessages[1];
			const custom = startRole === "custom" && from > 0 && entries[from - 1].sourceEntry.type === "custom_message" &&
				call?.role === "assistant" && call.stopReason === "toolUse";
			const range = entries.slice(custom ? from - 1 : from, to);
			if ((custom || startRole === "user") && !range.some((e: any) => e.sourceEntry.type === "compaction") &&
				JSON.stringify(range.flatMap((e: any) => e.messages.filter((m: any) => m.role !== "system"))) === JSON.stringify(p.turnPrefixMessages)) {
				p = { ...p, firstKeptEntryId: range[0].sourceEntry.id, isSplitTurn: false, turnPrefixMessages: [] };
				if (!custom) return p;
				// The same projection check below can recover the preceding
				// unanswered user input. Never interpret a custom message.
			}
		}
	}
	// Overflow recovery can also leave an omitted failed assistant *after*
	// the last user and mark just that user as a split-turn prefix.
	if (p.isSplitTurn && p.turnPrefixMessages.some(m => m.role !== "user")) return p;
	const entries = session.buildSessionProjection().entries;
	const cut = entries.findIndex((e: any) => e.sourceEntry.id === p.firstKeptEntryId);
	const messages = [...p.messagesToSummarize, ...p.turnPrefixMessages];
	let start = cut, n = messages.length, firstKeptEntryId = p.firstKeptEntryId;
	while (start > 0 && n > 1 && messages[n - 1].role === "user") {
		const prev = entries[--start];
		if (prev.sourceEntry.type === "compaction") break;
		const visible = prev.messages.filter((m: any) => m.role !== "system");
		if (!visible.length) continue;
		if (visible.length !== 1 || visible[0].role !== "user" ||
			JSON.stringify(visible[0]) !== JSON.stringify(messages[n - 1])) break;
		firstKeptEntryId = prev.sourceEntry.id;
		n--;
	}
	return n >= messages.length || n > p.messagesToSummarize.length ? p : {
		...p, messagesToSummarize: messages.slice(0, n), firstKeptEntryId, turnPrefixMessages: [], isSplitTurn: false,
	};
}

type Tail = { id: string; message: Messages[number] }[];

/** Advance only over answered work. Never cut inside a batch, past a call
 * missing its result, or between a run of unsent corrections and a wake. */
function laterBoundaries(tail: Tail) {
	const cuts: number[] = [];
	for (let i = 0; i < tail.length; i++) {
		const m = tail[i].message;
		if (m.role !== "assistant" || (m.stopReason !== "toolUse" && m.stopReason !== "stop")) continue;
		const ids = m.content.flatMap(b => b.type === "toolCall" ? [b.id] : []);
		const calls = new Set(ids);
		if (ids.length !== calls.size || (m.stopReason === "toolUse" && !ids.length)) break;
		while (i + 1 < tail.length) {
			const result = tail[i + 1].message;
			if (result.role !== "toolResult") break;
			if (!calls.delete(result.toolCallId)) return cuts;
			i++;
		}
		if (calls.size) break;
		const next = tail[i + 1]?.message;
		// A custom message (e.g. a Broker wake) also starts a Pi turn.
		if (next?.role === "user" || next?.role === "custom" || next?.role === "bashExecution" || next?.role === "branchSummary" ||
			(next?.role === "assistant" && (next.stopReason === "toolUse" || next.stopReason === "stop")))
			cuts.push(i + 1);
	}
	return cuts;
}

/** Repartition the edited projection, not raw journal entries. Pi still
 * owns the turn boundary, serialization, prompts, updates and checkpoint. */
function advanceCut(p: Preparation, tail: Tail, count: number): Preparation {
	const moved = tail.slice(0, count).map(e => e.message);
	const span = [...p.turnPrefixMessages, ...moved];
	const entries = [...span, tail[count].message].map(message => ({ type: "message", message })) as pi.SessionEntry[];
	const turn = pi.findTurnStartIndex(entries, span.length, 0);
	const split = turn < 0 ? span.length : turn;
	// Pi extracted file operations only up to the original boundary. Extend
	// that inventory without mutating the host preparation or reading files.
	const fileOps = { read: new Set(p.fileOps.read), written: new Set(p.fileOps.written), edited: new Set(p.fileOps.edited) };
	for (const m of moved) {
		const calls = m.role === "assistant" ? m.content.filter(b => b.type === "toolCall") :
			m.role === "toolResult" && "nestedCalls" in m ?
				(m.nestedCalls as { calls?: { name: string; arguments?: { path?: unknown } }[] } | undefined)?.calls ?? [] : [];
		for (const call of calls) {
			const path = call.arguments?.path;
			if (typeof path !== "string" || !path) continue;
			if (call.name === "read") fileOps.read.add(path);
			if (call.name === "write") fileOps.written.add(path);
			if (call.name === "edit") fileOps.edited.add(path);
		}
	}
	return { ...p, firstKeptEntryId: tail[count].id, fileOps,
		messagesToSummarize: [...p.messagesToSummarize, ...span.slice(0, split)],
		turnPrefixMessages: span.slice(split), isSplitTurn: split < span.length };
}

/** keepRecentTokens is Pi's visible-text target. Same-model replay data,
 * images and tool framing can make that suffix too big for the destination. */
export function planRetained(p: Preparation, session: RecoveryProjectionSession, model: RecoveryModel, settings: DestinationSettings) {
	if (!session.buildSessionProjection) throw new Error("recovery_source:projection_unsupported");
	const { entries } = session.buildSessionProjection();
	const cut = entries.findIndex(e => e.sourceEntry.id === p.firstKeptEntryId);
	if (cut < 0) throw new Error("recovery:missing_boundary");
	// Pi folds system updates into a single checkpoint on appendCompaction.
	const system = projectedSystem(entries.flatMap(e => e.messages));
	if (system) settings = { ...settings, transcriptText: JSON.stringify([system]) };
	const pending: Messages = [];
	for (const { messages } of [...entries].reverse()) {
		if (messages.some(m => m.role === "assistant" && m.stopReason === "stop")) break;
		pending.push(...messages.filter(m => m.role === "user"));
	}
	if (planDestination(pending, session, model, settings).kind !== "full") throw new Error("recovery:required_input_exceeds_budget");
	const tail: Tail = [];
	for (const { sourceEntry, messages } of entries.slice(cut)) {
		if (sourceEntry.type === "compaction") continue;
		for (const message of messages) if (!isSystemUpdate(message)) tail.push({ id: sourceEntry.id, message });
	}
	const plan = (from: number, summary = "") => planDestination([
		{ role: "compactionSummary", summary, tokensBefore: p.tokensBefore, timestamp: 0 },
		...tail.slice(from).map(e => e.message),
	], session, model, settings);
	// Prefer room for a substantial Pi reply, but do not reject a short
	// actual summary just because the preferred allowance was unavailable.
	const budget = destinationBudget(model, settings.reserveTokens);
	const room = Math.min(recoveryOutputTokenLimit(model), Math.floor(budget.inputTokens / 4));
	const fits = (preview: ReturnType<typeof plan>) => preview.kind === "full" && preview.remainingTokens >= room &&
		preview.remainingBytes >= Math.min(room * 3.25, budget.requestBytes / 4);
	const original = plan(0), tight = !fits(original);
	// Larger cuts monotonically reduce the suffix. Both passes respect the
	// same boundaries; neither can split or discard a pending tool exchange.
	let cuts: number[] | undefined;
	function earliest(ok: (count: number) => boolean) {
		cuts ??= laterBoundaries(tail);
		let lo = 0, hi = cuts.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (ok(cuts[mid])) hi = mid;
			else lo = mid + 1;
		}
		return cuts[lo];
	}
	const moved = tight ? earliest(count => fits(plan(count))) ?? cuts?.at(-1) ?? 0 : 0;
	const preparation = moved ? advanceCut(p, tail, moved) : p;
	const checkResult = (summary: string, count = moved) => {
		if (plan(count, summary).kind !== "full") throw new Error("recovery:retained_context_exceeds_budget");
	};
	if (original.kind !== "full") checkResult("");
	// A real split summary (including the file preview) can exceed the
	// estimate. Only ask Pi for an update if the completed summary would
	// fit at a strictly later safe boundary. Never resend the old history.
	const updateFor = (summary: string) => {
		if (plan(moved, summary).kind === "full") return;
		const next = earliest(count => count > moved && plan(count, summary).kind === "full");
		if (next === undefined) throw new Error("recovery:retained_context_exceeds_budget");
		const base = { ...preparation, previousSummary: summary, messagesToSummarize: [],
			turnPrefixMessages: [], isSplitTurn: false };
		return { moved: next, preparation: advanceCut(base, tail.slice(moved), next - moved) };
	};
	// Even when no messages need moving, Pi's ordinary output clamp uses
	// its own estimate, not this replay shape. Keep the managed payload
	// fence if a full output allowance would crowd the planned summary.
	const needsOutputClamp = original.kind === "full" &&
		budget.outputRoom(budget.inputTokens - original.remainingTokens + room) < (model.maxTokens ?? 0);
	return { preparation, tight, needsOutputClamp, moved, checkResult, updateFor };
}

export function addUsage(earlier: Usage, last: Usage): Usage {
	const sum = (a: any, b: any) => {
		const out = { ...b };
		for (const [key, value] of Object.entries(a)) if (typeof value === "number") out[key] = value + (b[key] ?? 0);
		return out;
	};
	return { ...sum(earlier, last), cost: { ...sum(earlier.cost, last.cost),
		totalFromProvider: (earlier.cost as any).totalFromProvider === true && (last.cost as any).totalFromProvider === true } };
}

// Only request scheduling belongs here. Pi supplies the prompts, role and
// tool conversion, previous-summary updates, split turn, file list and result.
// Exact-role comparisons stay local; this key may contain endpoint headers.
// Never persist it, include it in an exception or send it to a peer.
export function summaryEndpoint(model: any): string {
	return JSON.stringify([recoveryRouteKey(model), model?.baseUrl, model?.headers]);
}

// Only this request boundary can distinguish a refused request from error
// text resembling a refusal, including a string thrown by an adapter.
export class SummaryRefusal extends Error {}
export class CheckpointTextLimit extends Error {}
// Issued only by the live, bound request observer, never by SDK prose.
export class ServiceRefusal extends Error {
	readonly until: number;
	constructor(until: number) { super("Service unavailable"); this.until = until; }
}
// This decision is made before dispatch. A server can quote its text, but
// cannot create the local exception that authorizes a smaller batch.
export class SerializedRequestLimit extends Error {}
function agreesWithRefusal(status: number | undefined, text: unknown) {
	if (typeof text !== "string" || text.length > 512) return false;
	const error = text.trim().replace(/^Error:\s*/i, "");
	// Compare the *kind* of the complete envelope, not just a leading
	// number. An adapter can report a different upstream error in its body.
	const quota = /^(?:429 (?:Usage limit reached|Too many requests)|You have hit your ChatGPT usage limit(?: \([a-z0-9 _-]{1,48} plan\))?)\.(?: Try again in ~\d+ min\.)?$/i.test(error);
	if (status === 429) return quota;
	if (status === 402) return /^(?:HTTP(?:\/\d(?:\.\d)?)? )?402 (?:Payment Required|Insufficient balance)\.?$/i.test(error);
	if (status !== 400 && status !== 413) return false;
	const size = /^(?:(?:HTTP(?:\/\d(?:\.\d)?)? )?(400|413) )?(?:maximum context length exceeded|context length exceeded|context window exceeded)\.?$/i.exec(error);
	return !!size && (!size[1] || Number(size[1]) === status);
}

// The SDK can normalize a missing/unknown status to "stop" and merge a
// refusal block into text. Check the public raw event before that conversion.
function exactTerminal(route: string, id: string) {
	let seen = false, invalid = false, finished = false, responseId: string | undefined;
	let differentModel = false;
	type Block = { id?: string; phase?: string; text: string };
	const done: Block[] = [], ids = new Set<string>(), closed = new Set<number>();
	const pending = new Map<number, { id?: string; type: string; phase?: string; parts: Map<number, string> }>();
	let mirrored = false;
	function record(item: any, into: Block[]) {
		if (item?.type === "reasoning") {
			if (item.status != null && item.status !== "completed") invalid = true;
			return;
		}
		if (item?.type !== "message" || item.role !== "assistant" || item.status !== "completed" ||
			(item.phase != null && item.phase !== "commentary" && item.phase !== "final_answer") ||
			(item.id !== undefined && (typeof item.id !== "string" || !item.id)) ||
			!Array.isArray(item.content) || !item.content.length || item.content.some((c: any) =>
				c?.type !== "output_text" || typeof c.text !== "string")) { invalid = true; return; }
		into.push({ id: item.id, phase: item.phase ?? undefined, text: item.content.map((c: any) => c.text).join("") });
	}
	function observeItem(e: any) {
		const i = e.output_index, item = e.item, slot = pending.get(i);
		if (i !== undefined && (!Number.isSafeInteger(i) || i < 0 || closed.has(i))) { invalid = true; return; }
		if (e.type === "response.output_item.added") {
			if (slot || i === undefined || !["message", "reasoning"].includes(item?.type)) { invalid = true; return; }
			pending.set(i, { id: item.id, type: item.type, phase: item.phase, parts: new Map() });
		} else if (e.type === "response.output_item.done") {
			if (item?.id !== undefined) {
				if (ids.has(item.id)) invalid = true;
				ids.add(item.id);
			}
			if (slot) {
				if (slot.type !== item?.type || (slot.id !== undefined && slot.id !== item?.id) ||
					(slot.phase != null && slot.phase !== item?.phase)) invalid = true;
				for (const [k, text] of slot.parts) if (item?.content?.[k]?.text !== text) invalid = true;
				pending.delete(i);
			}
			if (i !== undefined) closed.add(i);
			record(item, done);
		} else {
			const k = e.content_index, text = e.type === "response.output_text.done" ? e.text : e.part?.text;
			if (slot?.type !== "message" || !Number.isSafeInteger(k) || k < 0 || typeof text !== "string" ||
				(e.item_id !== undefined && slot.id !== e.item_id) || (slot.parts.has(k) && slot.parts.get(k) !== text)) invalid = true;
			else slot.parts.set(k, text);
		}
	}
	return {
		observe(event: any, actual: Model) {
			seen = true;
			const r = event?.response, type = event?.type;
			if (r?.model !== undefined && r.model !== id) differentModel = true;
			if (finished || summaryEndpoint(actual) !== route || typeof type !== "string" || type === "error" ||
				type === "response.failed" || type === "response.incomplete" || type.startsWith("response.refusal.") ||
				(r?.model !== undefined && r.model !== id) || r?.error != null || r?.incomplete_details != null) invalid = true;
			if (r?.id !== undefined) {
				if (typeof r.id !== "string" || !r.id || (responseId && responseId !== r.id)) invalid = true;
				responseId = r.id;
			}
			if (type === "response.output_item.added" || type === "response.output_item.done" || type === "response.output_text.done" ||
				type === "response.content_part.done" && event.part?.type === "output_text") observeItem(event);
			if (type === "response.content_part.done" && event.part?.type === "refusal") invalid = true;
			if (type !== "response.completed" && type !== "response.done") return;
			finished = true;
			if (!r?.id || r.status !== "completed" || !Array.isArray(r.output) || !done.length || pending.size ||
				(r.end_turn !== undefined && r.end_turn !== true)) { invalid = true; return; }
			// Some servers omit the repeated items. The actual done events
			// still have to cover every returned text block, in order.
			if (r.output.length) {
				mirrored = true;
				const final: Block[] = [];
				for (const item of r.output) record(item, final);
				if (JSON.stringify(final) !== JSON.stringify(done)) invalid = true;
			}
		},
		quiet: () => !seen,
		differentModel: () => differentModel,
		finalContent(message: any) {
			if (!finished || invalid || (message.responseId !== undefined && message.responseId !== responseId) ||
				(message.endTurn !== undefined && message.endTurn !== true)) return;
			const texts = message.content.filter((c: any) => c?.type === "text");
			if (texts.length !== done.length || done.some((b, i) => texts[i].text !== b.text)) return;
			// Pi concatenates all text, including progress messages. Never commit a
			// draft. Preserve legacy unphased answers, thinking and the full usage.
			if (done.every(b => !b.phase)) return message.content;
			if (done.at(-1)?.phase !== "final_answer" || done.slice(0, -1).some(b => b.phase !== "commentary")) return;
			if (done.length === 1) return message.content;
			if (!mirrored || done.some(b => !b.id)) return;
			return message.content.filter((c: any) => c.type !== "text" || c === texts.at(-1));
		},
	};
}

// Pi 1.11 Codex SSE accepts per-request fetch. Its final JSON may be zstd
// compressed *after* onPayload. Neither a response callback nor an admission
// callback alone covers a redirect, a second attempt, or a changed body.
type AuthorizeWire = (url: string, headers: Headers) => boolean;

// Pi's public Codex adapter can omit Retry-After and relative resets, and
// rounds absolute resets to whole minutes. Keep only the numeric lower
// bound from a validated rejection, never headers, body, or credentials.
function quotaBoundary(response: Response, at: number, error?: { resets_at?: number; resets_in_seconds?: number }) {
	const delay = response.headers.get("retry-after")?.trim();
	const millis = response.headers.get("retry-after-ms")?.trim();
	const date = delay && /^[A-Z][a-z]{2}, /.test(delay) ? Date.parse(delay) : NaN;
	const absolute = Number.isFinite(date) && new Date(date).toUTCString() === delay ? date : 0;
	const seconds = delay && /^\d+(?:\.\d+)?$/.test(delay) ? Math.ceil(Number(delay) * 1000) : 0;
	const ms = millis && /^\d+$/.test(millis) ? Number(millis) : 0;
	const until = Math.max(absolute, at + ms, at + seconds,
		(error?.resets_at ?? 0) * 1000, at + (error?.resets_in_seconds ?? 0) * 1000);
	if (!Number.isSafeInteger(until) || until > 8_640_000_000_000_000) return "recovery:conflicting_response";
	return until > at ? until : undefined;
}

// A gateway can include both forms. An unusable delay is not permission
// to retry immediately. Keep the boundary on the monotonic clock.
function serviceBoundary(response: Response, at: number) {
	const seconds = response.headers.get("retry-after")?.trim();
	const ms = response.headers.get("retry-after-ms")?.trim();
	if ((ms !== undefined && !/^\d+$/.test(ms)) ||
		(seconds !== undefined && !/^\d+(?:\.\d+)?$/.test(seconds) &&
			(!Number.isFinite(Date.parse(seconds)) || new Date(seconds).toUTCString() !== seconds))) return "recovery:conflicting_response";
	const until = quotaBoundary(response, at);
	return typeof until === "number" ? performance.now() + until - at : until ?? 0;
}
const serviceMessage = /^(?:503 )?Service unavailable\.?$/i;

// The Codex adapter replaces *any* JSON error on 429 with a usage-limit
// message. It also does this for some error codes on other statuses. Neither
// normalization can authorize sending the conversation to another account.
async function summaryHttpFailure(response: Response, signal: AbortSignal) {
	const conflict = "recovery:conflicting_response", { status } = response, at = Date.now();
	if (response.ok) return;
	if (!response.body) return conflict;
	const reader = response.clone().body!.getReader();
	const cancel = () => { void reader.cancel().catch(() => {}); };
	signal.addEventListener("abort", cancel, { once: true });
	try {
		let text = "";
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let remaining = 4096;
		for (;;) {
			signal.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;
			if ((remaining -= value.byteLength) < 0) return conflict;
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
		if (agreesWithRefusal(status, text)) return status === 429 ? quotaBoundary(response, at) : undefined;
		// Preserve Pi's own handling of ordinary temporary gateway errors.
		// Never let a hidden limit, policy or context claim enter that path.
		if (status >= 500 && !/[\\]|limit|quota|balance|context|40[023]|413|429|access|policy|flagged/i.test(text)) {
			const body = /^\s*\{\s*"error"\s*:\s*\{\s*"message"\s*:\s*"([^"\r\n]+)"\s*\}\s*\}\s*$/.exec(text)?.[1] ?? text.trim();
			const claim = /^(?:HTTP(?:\/\d(?:\.\d)?)? )?(5\d\d)\b/i.exec(body);
			if (claim && Number(claim[1]) !== status) return conflict;
			const until = serviceBoundary(response, at);
			return typeof until === "string" ? until : { until, unavailable: status === 503 && serviceMessage.test(body) };
		}
		const raw = JSON.parse(text), error = raw?.error;
		// Narrow, flat, unambiguous envelopes only. Excluding whitespace
		// outside strings a round trip also rejects duplicate keys.
		if (!error || Object.keys(raw).length !== 1 || typeof error !== "object" || Array.isArray(error) ||
			text.includes("\\") || text.replace(/"[^"]*"|\s+/g, s => s.startsWith('"') ? s : "") !== JSON.stringify(raw)) return conflict;
		const access = compactionAccessFailure(error.message);
		// Let Pi apply its own retry predicate to an unambiguous, temporary
		// verification outage. Mixed quota/access envelopes are terminal.
		if (status === 503 && access === "access_verification" && Object.keys(error).length === 1 &&
			/^Unable to verify Daybreak(?: Blue)? access\.?$/i.test(error.message)) return;
		if (access) return access === "policy" ? "This content was flagged for possible cybersecurity risk" : "recovery:verification_conflict";
		if (status !== 429) {
			const codes = status === 402 ? ["insufficient_balance", "payment_required"] : ["context_length_exceeded", "context_window_exceeded"];
			if (!agreesWithRefusal(status, error.message) || Object.keys(error).some(k => !["code", "type", "message"].includes(k)) ||
				["code", "type"].some(k => k in error && !codes.includes(error[k]))) return conflict;
			return;
		}
		if (Object.keys(error).some(k => !["code", "type", "message", "plan_type", "resets_at", "resets_in_seconds"].includes(k))) return conflict;
		for (const key of ["code", "type"]) if (key in error && !["usage_limit_reached", "rate_limit_exceeded", "insufficient_quota"].includes(error[key])) return conflict;
		for (const key of ["resets_at", "resets_in_seconds"]) if (key in error && (!Number.isSafeInteger(error[key]) || error[key] < 0)) return conflict;
		if ("plan_type" in error && (typeof error.plan_type !== "string" || !/^[a-z0-9 _-]{1,48}$/i.test(error.plan_type))) return conflict;
		if ("message" in error) {
			if (!agreesWithRefusal(429, error.message) && !["quota exceeded", "Usage limit reached.", "Too many requests."].includes(error.message)) return conflict;
		} else if (!error.type && !error.code) return conflict;
		return quotaBoundary(response, at, error);
	} catch { return conflict; }
	finally { signal.removeEventListener("abort", cancel); cancel(); }
}

// Pi's outer policy can classify even "429 Usage limit reached." as a
// transient failure. Preserve the entire message and expose its confirmed
// category to Pi. A different host policy must fail closed, never redial.
export function terminalQuotaError(message: ai.AssistantMessage) {
	if (!ai.isRetryableAssistantError(message)) return message.errorMessage!;
	const errorMessage = "HTTP 429 (quota exceeded): " + message.errorMessage;
	if (ai.isRetryableAssistantError({ ...message, errorMessage })) throw new Error("recovery:conflicting_response");
	return errorMessage;
}

// Request-local veto only. No provider selection, cooldown, session writes
// or success inference here. Keep the caller's fetch and abort ownership.
export function codexSummaryHttp(signal: AbortSignal, send?: typeof globalThis.fetch,
	policy: "ordinary" | "adapter-retry" | "exact" = "ordinary", delayLimit?: number) {
	const adapterRetry = policy === "adapter-retry";
	// onResponse runs before the adapter can discard the refusal, sleep,
	// or reject a long server delay as a local retry configuration error.
	const terminal = "429: summary usage limit reached (quota exceeded).";
	let rejected: Response | undefined, stopped = false;
	let refused: string | undefined, status: number | undefined, calls = 0;
	let retryAt: number | undefined, retryBoundary = 0, clean = 0;
	const unknown = "recovery:summary_outcome_unknown";
	const transient = () => status === 500 || status === 502 || status === 503 || status === 504;
	const check = () => { signal.throwIfAborted(); if (refused) throw new Error(refused); };
	// The server can also send response.failed inside HTTP 200. A thrown
	// fetch or a stream error cannot stand in for a rejected HTTP request.
	const conflict = (error: unknown) => typeof error === "string" && status !== undefined &&
		/(?:\b40[02]\b|\b413\b|\b429\b|usage limit|exceeded_current_quota_error|recovery:|context (?:overflow|window|length)|maximum context|too many tokens|token limit exceeded|input is too long)/i.test(error) &&
		!agreesWithRefusal(status, error);
	const fetch: typeof globalThis.fetch = async (url, init) => {
		check();
		if (stopped) throw new Error(terminal);
		// Stock can mistake its own parsed payment error for a network
		// failure. Keep the single observed refusal; never dispatch again.
		if (policy !== "exact" && status === 402 && calls === 1) throw new Error("402 Payment Required.");
		// Only an actual, non-conflicting temporary HTTP refusal can be
		// retried here. No response and an accepted stream are both unknown.
		// The exact role already has a stricter dispatch owner and its own
		// proof of a rejected second call. Do not mask that receipt.
		if (policy !== "exact" && status !== undefined && !transient()) {
			refused = unknown;
			throw new Error(refused);
		}
		if (retryBoundary && delayLimit !== undefined) {
			await waitForService(retryBoundary, signal);
			check(); init?.signal?.throwIfAborted();
		}
		calls++;
		retryBoundary = 0;
		retryAt = undefined;
		status = 0; // Never borrow the last response during a transport retry.
		let response: Response;
		try { response = await (send ?? globalThis.fetch)(url, init); }
		catch (error) {
			if (conflict(error instanceof Error ? error.message : error)) refused = "recovery:conflicting_response";
			check();
			throw error;
		}
		status = response.status;
		const evidence = await summaryHttpFailure(response, signal);
		if (typeof evidence === "number") retryAt = evidence;
		else if (typeof evidence === "object") {
			retryBoundary = evidence.until;
			if (evidence.unavailable) clean++;
			if (delayLimit !== undefined && retryBoundary > performance.now() + delayLimit && adapterRetry)
				refused = "recovery:service_delay_limit";
		} else refused = evidence;
		if (refused || signal.aborted) void response.body?.cancel().catch(() => {});
		check();
		if (adapterRetry && status === 429) rejected = response;
		return response;
	};
	const onResponse = adapterRetry ? (info: { status: number }) => {
		check();
		if (!rejected) return;
		void rejected.body?.cancel().catch(() => {});
		if (info.status !== 429 || calls !== 1 || stopped) {
			refused = "recovery:conflicting_response";
			throw new Error(refused);
		}
		stopped = true;
		throw new Error(terminal);
	} : undefined;
	return { fetch, onResponse, get status() { return status; }, get calls() { return calls; },
		get retryBoundary() { return retryBoundary; }, get unavailable() { return !!calls && calls === clean && !refused; },
		get serviceLimit() { return !!calls && calls === clean && refused === "recovery:service_delay_limit"; },
		get retryAt() { return calls === 1 && status === 429 ? retryAt : undefined; }, check(error: unknown, message?: ai.AssistantMessage) {
		check();
		if (stopped && error === terminal) return 429;
		if (stopped || ((status === 429 || status === 402) && calls !== 1) || conflict(error)) throw new Error("recovery:conflicting_response");
		// A later rejection does not establish the outcome of a prior POST.
		if (calls === 1 && (status === 402 || status === 429) && agreesWithRefusal(status, error)) return status;
		// Pi's outer retry creates a NEW stream and a fresh fetch closure.
		// Stop at this result, before a lost POST or a broken HTTP 200 can
		// turn into a repeat. An adapter failing before fetch is unchanged.
		if (policy !== "exact" && status !== undefined && !transient() && message && ai.isRetryableAssistantError(message)) throw new Error(unknown);
	} };
}

async function waitForService(until: number, signal: AbortSignal) {
	while (until > performance.now()) {
		signal.throwIfAborted();
		await sleep(Math.ceil(until - performance.now()), undefined, { signal });
	}
}

function exactDispatch(model: Model, maxTokens: number, check: () => void, authorize?: AuthorizeWire, allowAdapterRetry = false, beforeSend?: () => void, relay?: typeof globalThis.fetch) {
	const base = model.baseUrl?.replace(/\/+$/, "");
	const expected = !base ? undefined : base.endsWith("/codex/responses") ? base :
		base + (base.endsWith("/codex") ? "/responses" : "/codex/responses");
	let snapshot: string | undefined, attempted = false, status: number | undefined, conflict = false, sent = 0;
	const send: typeof globalThis.fetch = async (url, init) => {
		// Only codexSummaryHttp can reach a second send after a checked
		// temporary response. Exact roles and checkpoint updates stay single-use.
		if (attempted && !allowAdapterRetry) { conflict = true; throw new Error("recovery:summary_replay"); }
		attempted = true;
		check(); init?.signal?.throwIfAborted();
		if (!expected || typeof url !== "string" || url !== expected || init?.method !== "POST" || !snapshot)
			throw new Error("recovery:summary_dispatch");
		const headers = new Headers(init.headers), encoding = headers.get("content-encoding");
		if (authorize && !authorize(url, headers)) throw new Error("recovery:summary_binding");
		const body = init.body;
		const equal = typeof body === "string" ? !encoding && body === snapshot :
			encoding === "zstd" && body instanceof Uint8Array && typeof zlib.zstdDecompressSync === "function" &&
			zlib.zstdDecompressSync(body, { maxOutputLength: Buffer.byteLength(snapshot) }).equals(Buffer.from(snapshot));
		if (!equal) throw new Error("recovery:summary_payload_changed");
		const p = JSON.parse(snapshot);
		if (p?.model !== model.id || !Number.isSafeInteger(p.max_output_tokens) || p.max_output_tokens <= 0 ||
			p.max_output_tokens > maxTokens) throw new Error("recovery:summary_payload_route");
		beforeSend?.();
		check(); init.signal?.throwIfAborted();
		sent++;
		const response = await (relay ?? globalThis.fetch)(url, { ...init, headers, redirect: "error" });
		if (response.redirected || (response.url && response.url !== expected)) throw new Error("recovery:summary_redirect");
		status = response.status;
		return response;
	};
	return {
		send, get sent() { return sent; }, capture(payload: unknown) {
			const json = JSON.stringify(payload);
			if (!json || (snapshot && snapshot !== json) || attempted) throw new Error("recovery:summary_payload_changed");
			snapshot = json;
		},
		// No fetch response is normal on a network error. Do not convert its
		// text into proof of a refusal, even if the adapter swallows the error.
		agrees: (receipt?: number) => attempted && !conflict && status !== undefined && status === receipt,
	};
}

export async function compactOnRoute(options: {
	preparation: Preparation; model: Model; focus?: string; thinking?: any; signal: AbortSignal;
	stream: (model: Model, context: any, options: any) => any; retry?: Parameters<typeof pi.compact>[9];
	pendingInput?: () => Promise<void> | undefined;
	onAccountRefusal?: (status: 402 | 429, retryAt?: number) => void;
	onPartComplete?: () => void;
	// A supported, owned ordinary route can prove more than a generic adapter.
	automaticWire?: AuthorizeWire;
	automaticRelay?: typeof globalThis.fetch;
	beforeAutomaticSend?: () => void;
	onResponseEvidence?: (calls: number, status?: number) => void;
	allowCheckpointUpdate?: () => boolean;
	check: () => void; onStep: (requestTokens: number) => void; scale?: number; exactResponse?: boolean; authorizeWire?: AuthorizeWire;
}) {
	const { model, focus, signal, thinking, check, scale = 1 } = options;
	// getSettings() can contain partial overrides (enabled:true with no
	// retry limit). Resolve defaults with Pi, not a second set of constants.
	// A disconnect after submission is ambiguous. For an explicit summary
	// role only the owner in routePiSummary handles definitive refusals. Keep
	// Pi in charge of ordinary retries; a service boundary can postpone or veto one.
	if (options.exactResponse && model.api !== "openai-codex-responses") throw new Error("recovery:unsupported_summary_transport");
	const settings = options.exactResponse ? undefined : pi.SettingsManager.inMemory({ retry: options.retry });
	const retry = settings?.getRetrySettings();
	const transportRetry = model.api === "openai-codex-responses" && settings?.getProviderRetrySettings?.();
	const p = { ...options.preparation,
		messagesToSummarize: summaryInput(options.preparation.messagesToSummarize),
		turnPrefixMessages: summaryInput(options.preparation.turnPrefixMessages) };
	const maxTokens = scale === 1 && summaryFits(summaryShape(p, focus), model, model.maxTokens)
		? model.maxTokens : recoveryOutputTokenLimit(model);
	const key = options.exactResponse ? summaryEndpoint : recoveryRouteKey;
	const route = key(model);
	let completed = 0, completeReply = false;
	const owned = !options.exactResponse && model.api === "openai-codex-responses" && !!options.automaticWire;
	const agentCap = retry && "maxAgentDelayMs" in retry && typeof retry.maxAgentDelayMs === "number" ? retry.maxAgentDelayMs : 60_000;
	const providerCap = transportRetry && transportRetry.maxRetryDelayMs;
	const serviceCap = Math.max(0, Math.min(60_000, agentCap, providerCap || 60_000));
	let attempts = 0, unavailable = 0, partFailures = 0, nextRequest = 0;
	let collecting = false, reducing = false;
	const parts: { text: string; usage: Usage }[] = [];
	const admitted = (payload: unknown, actual = model) => {
		signal.throwIfAborted(); check();
		if (key(actual) !== route) throw new Error("recovery:stale_route");
		if (!fitsDestination(payload, model, maxTokens)) throw new SerializedRequestLimit("recovery:serialized_request_budget");
	};
	const stream = async (actual: Model, context: any, opts: any) => {
		completeReply = false;
		// Pi decides *whether* to retry. Wait only if it actually asks for
		// another stream. Do not prolong the old deadline or admit stale work.
		if (nextRequest) {
			await waitForService(nextRequest, opts.signal ?? signal);
			nextRequest = 0;
			check();
		}
		attempts++;
		options.onStep(estimateRecoveryTokens(JSON.stringify(context)));
		admitted(context, actual);
		let status: number | undefined, conflicting = false;
		const receipt = async (info: any, endpoint: Model) => {
			if (status !== undefined || !Number.isInteger(info?.status) || info.status < 200 || info.status > 599 ||
				!endpoint || key(endpoint) !== route) conflicting = true;
			status = info?.status;
			return opts.onResponse?.(info, endpoint);
		};
		const strict = options.exactResponse || reducing;
		if (owned && opts.fetch) throw new Error("recovery:summary_dispatch");
		const terminal = strict || owned ? exactTerminal(summaryEndpoint(model), model.id) : undefined;
		const dispatch = strict || owned ? exactDispatch(model, maxTokens, () => {
			opts.signal?.throwIfAborted(); signal.throwIfAborted(); check();
			if (key(model) !== route) throw new Error("recovery:stale_route");
		}, options.exactResponse ? options.authorizeWire : options.automaticWire, !strict,
			owned ? options.beforeAutomaticSend : undefined, owned ? options.automaticRelay : undefined) : undefined;
		const adapterRetry = !strict && (opts.maxRetries ?? (transportRetry && transportRetry.maxRetries) ?? 0) > 0;
		const http = model.api === "openai-codex-responses" ? codexSummaryHttp(opts.signal ?? signal, dispatch?.send ?? opts.fetch,
			strict ? "exact" : adapterRetry ? "adapter-retry" : "ordinary", owned ? serviceCap : undefined) : undefined;
		// Some owned adapters normalize the local onPayload exception to
		// an assistant error. Keep the veto local to this stream, not the
		// next retry, prefix or summary. Do not reconstruct it from text.
		let blocked: SerializedRequestLimit | undefined;
		const admission = (payload: unknown, route?: Model) => {
			const verify = () => {
				opts.signal?.throwIfAborted();
				if (blocked) throw blocked;
				try { admitted(payload, route); }
				catch (error) {
					if (error instanceof SerializedRequestLimit) blocked = error;
					throw error;
				}
				dispatch?.capture(payload);
			};
			const pending = options.pendingInput?.();
			return pending ? pending.then(verify) : verify();
		};
		const response = await options.stream(actual, context, { ...opts, disableContinuation: true, maxTokens,
			// A socket can send response.create and close before the first delta.
			// An SSE fallback then looks like the *only* request to the HTTP
			// observer. Keep all owned dispatches on the observed transport.
			...(dispatch && { transport: "sse" }),
			...(http && { fetch: http.fetch }),
			...(http?.onResponse && { onResponse: async (info: any, endpoint: Model) => {
				await opts.onResponse?.(info, endpoint);
				http.onResponse!(info);
			} }),
			...(transportRetry && transportRetry.maxRetries !== undefined && opts.maxRetries === undefined &&
				{ maxRetries: transportRetry.maxRetries, maxRetryDelayMs: transportRetry.maxRetryDelayMs }),
			...(strict && { onResponse: receipt, maxRetries: 0 }),
			...(terminal ? {
				onProviderStreamEvent: (event: unknown, endpoint: Model) => {
					terminal.observe(event, endpoint);
					return opts.onProviderStreamEvent?.(event, endpoint);
				} } : {}),
			onPayload: admission, [PAYLOAD_ADMISSION]: admission });
		return { result: async () => {
			let message = await response.result();
			opts.signal?.throwIfAborted(); check();
			if (blocked) throw blocked;
			if (http) options.onResponseEvidence?.(dispatch?.sent ?? http.calls, dispatch && !dispatch.sent ? undefined : http.status);
			const same = message.role === "assistant" && message.provider === model.provider && message.model === model.id && message.api === model.api;
			const emptyFailure = same && message.stopReason === "error" && Array.isArray(message.content) && !message.content.length;
			// An adapter may have its own retry budget. When we vetoed its
			// delay ourselves, the SDK saw a local error instead of the 503.
			if (owned && !strict && http?.serviceLimit && dispatch?.agrees(503) && terminal?.quiet() &&
				unavailable === attempts - 1 && emptyFailure && message.errorMessage === "recovery:service_delay_limit")
				throw new ServiceRefusal(http.retryBoundary);
			const denied = http?.check(message.errorMessage, message);
			if (owned && !strict && http && dispatch) {
				if (terminal?.differentModel()) throw new Error("recovery:conflicting_response");
				const clean = emptyFailure && http.unavailable && dispatch.agrees(503) && terminal?.quiet() &&
					typeof message.errorMessage === "string" && serviceMessage.test(message.errorMessage);
				if (clean) unavailable++;
				if (message.stopReason === "error") {
					partFailures++;
					const retrying = !!retry?.enabled && partFailures <= retry.maxRetries && ai.isRetryableAssistantError(message);
					const beyond = http.retryBoundary > performance.now() + serviceCap;
					if (clean && unavailable === attempts && (!retrying || beyond)) throw new ServiceRefusal(http.retryBoundary);
					if (beyond) throw new Error("recovery:service_delay_limit");
					nextRequest = http.retryBoundary;
					// Leave the first retries fast. Reserve the last already-authorized
					// attempt for a real recovery interval, never another retry loop.
					if (retrying && clean && partFailures >= 3 && partFailures === retry?.maxRetries && !nextRequest)
						nextRequest = performance.now() + serviceCap;
				}
			}
			// The ordinary route keeps Pi's retry and refusal handling, not a
			// weaker standard of success. An SDK stop can be a normalized unknown
			// status or include commentary that is not the final answer.
			if (strict || (owned && message.stopReason !== "error")) {
				if (!same) throw new Error("recovery:summary_response_route_changed");
				const failed = message.stopReason === "error";
				const observed = strict ? status : http?.status;
				const confirmed = dispatch?.agrees(observed);
				const final = !failed && Array.isArray(message.content) ? terminal?.finalContent(message) : undefined;
				if ((!failed && !confirmed) || conflicting || !Array.isArray(message.content) || (failed ? message.content.length !== 0 :
					message.errorMessage || observed !== 200 || !final ||
					message.content.some((b: any) => !(b?.type === "text" && typeof b.text === "string") &&
						!(b?.type === "thinking" && typeof b.thinking === "string")))) throw new Error("recovery:conflicting_response");
				// Never replay a successful prefix on another account. Pi cannot
				// restart only the failed update on that route with its prior usage.
				if (failed && confirmed && terminal?.quiet() && agreesWithRefusal(status, message.errorMessage)) {
					// A later 402/429 still benches that account. Only the first
					// part can yield a routable refusal of the entire synthesis.
					if (denied) options.onAccountRefusal?.(denied, http?.retryAt);
					if (!completed) throw new SummaryRefusal("Summarization failed: " + message.errorMessage);
				}
				if (!failed) {
					if (collecting && !strict && http?.calls === 1 && message.stopReason === "stop" &&
						message.usage && final === message.content)
						parts.push({ text: ai.contentText(message.content), usage: message.usage });
					message = { ...message, content: final };
					completed++;
				}
			} else if (denied && emptyFailure) {
				options.onAccountRefusal?.(denied, http?.retryAt);
				if (denied === 429) message = { ...message, errorMessage: terminalQuotaError(message) };
			}
			if (message.stopReason !== "error" && (message.stopReason !== "stop" ||
				!message.content?.some((b: any) => b.type === "text" && b.text?.trim()) ||
				message.content.some((b: any) => b.type === "toolCall"))) throw new Error("recovery:incomplete_summary");
			completeReply = message.stopReason === "stop";
			if (completeReply) { partFailures = 0; options.onPartComplete?.(); }
			return message;
		} };
	};
	const fits = (messages: Messages, previous?: string) => summaryFits([requestSize(messages, previous, focus)], model, maxTokens, scale);
	// An overlong split prefix is itself a sequence of earlier messages. Feed
	// those through Pi's update path, without duplicating them as a turn prefix.
	if (p.isSplitTurn && ((!p.messagesToSummarize.length && p.previousSummary) || !fits(p.turnPrefixMessages))) {
		p.messagesToSummarize = [...p.messagesToSummarize, ...p.turnPrefixMessages];
		p.isSplitTurn = false; p.turnPrefixMessages = [];
	}
	const prior: Usage[] = [];
	while (p.messagesToSummarize.length && !fits(p.messagesToSummarize, p.previousSummary)) {
		// Largest chronological prefix that fits, leaving a real final batch for compact().
		let lo = 0, hi = p.messagesToSummarize.length;
		while (lo + 1 < hi) {
			const mid = (lo + hi) >>> 1;
			if (fits(p.messagesToSummarize.slice(0, mid), p.previousSummary)) lo = mid;
			else hi = mid;
		}
		if (!lo) throw new Error("recovery:single_message_or_previous_summary_exceeds_budget");
		const next = await pi.generateSummaryWithUsage(p.messagesToSummarize.slice(0, lo), model, p.settings.reserveTokens, undefined,
			undefined, signal, focus, p.previousSummary, thinking, stream as any, undefined, retry);
		check();
		prior.push(next.usage);
		p.previousSummary = next.text;
		p.messagesToSummarize = p.messagesToSummarize.slice(lo);
	}
	// Only the host can decide whether its assembled checkpoint (including
	// split-turn framing) fits. A provider error quoting this is not proof.
	completeReply = false;
	collecting = owned;
	const compact = (input: Preparation, instructions?: string) => pi.compact(input, model, undefined, undefined,
		instructions, signal, thinking, stream as any, undefined, reducing ? undefined : retry);
	let result: Awaited<ReturnType<typeof pi.compact>>;
	try { result = await compact(p, focus); }
	catch (error) {
		if (!completeReply || !(error instanceof Error) || error.message !==
			"Compaction checkpoint exceeds the text budget; history is unchanged. Retry /compact with a narrower focus.") throw error;
		check();
		// The host rejected its assembled text, not a POST. Carry forward the
		// complete replies (including both sides of a split), never the source
		// messages. Pi still makes the update, inventory and cut at the same ID.
		const split = p.isSplitTurn && p.turnPrefixMessages.length > 0;
		if (!owned || parts.length !== (split ? 2 : 1) || !parts.every(part => part.text.trim()))
			throw new CheckpointTextLimit(error.message);
		const shorter = [focus, "Condense the completed checkpoint below 12000 characters. Keep constraints, corrections, completed actions, unresolved outcomes and pending input."].filter(Boolean).join("\n");
		const input = { ...p, previousSummary: parts.map(part => part.text).join("\n\n---\n\n**Turn Context (split turn):**\n\n"),
			messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false };
		if (!summaryFits(summaryShape(input, shorter), model, maxTokens, scale) || !options.allowCheckpointUpdate?.())
			throw new CheckpointTextLimit(error.message);
		for (const part of parts) prior.push(part.usage);
		collecting = false;
		reducing = true;
		completeReply = false;
		try { result = await compact(input, shorter); }
		catch (second) {
			if (completeReply && second instanceof Error && second.message === error.message) throw new CheckpointTextLimit(error.message);
			throw second;
		}
	}
	check();
	for (const used of prior) result.usage = result.usage ? addUsage(used, result.usage) : used;
	return result;
}
