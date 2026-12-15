import { convertToLlm } from "@earendil-works/pi-coding-agent";
import type { RecoveryProjectionSession } from "./recovery-session.ts";

export interface RecoveryModel {
	provider?: string;
	id?: string;
	api?: string;
	contextWindow?: number;
	maxTokens?: number;
	maxInputTokens?: number;
	inputLimits?: { maxRequestBytes?: number };
}

const positive = (value: number | undefined, fallback: number) =>
	Number.isSafeInteger(value) && value! > 0 ? value! : fallback;

/** Local estimate, not a tokenizer. Allow less than Pi's 3.5 chars/token for
 * code/JSON, with extra weight for multibyte text. Count the serialized shape
 * again after provider and extension transformations. */
export function estimateRecoveryTokens(text: string): number {
	const bytes = Buffer.byteLength(text);
	return Math.ceil((bytes + (bytes - text.length)) / 3.25);
}

/** A response shares the context with input. Pi's compaction reserve already
 * includes output/thinking headroom; don't debit it a second time. The final
 * request may declare a larger output than the working estimate. */
export function destinationBudget(model: RecoveryModel, reserveTokens?: number, requestedOutput?: number) {
	const window = positive(model.contextWindow, 0);
	if (window < 8192) throw new Error("recovery:unknown_or_small_window");
	const margin = Math.min(4096, Math.ceil(window * 0.05));
	const output = positive(requestedOutput, Math.min(positive(model.maxTokens, 16384), 32768, Math.floor(window / 4)));
	const reserve = Math.max(positive(reserveTokens, 0), output + margin);
	return {
		inputTokens: Math.max(0, Math.min(positive(model.maxInputTokens, window) - margin, window - reserve)),
		// A separate memory/transport bound, never a conversion of contextWindow to bytes.
		requestBytes: Math.min(16 * 1024 * 1024, positive(model.inputLimits?.maxRequestBytes, Infinity)),
		// Some SDKs default to the entire model output cap, then clamp using a
		// different input estimate. Leave room for framing, but preserve the
		// output allowance we planned for. Never raise a smaller caller cap.
		outputRoom: (input: number) => Math.max(output, window - margin - Math.ceil(input * 1.05)),
	};
}

export function fitsDestination(payload: any, model: RecoveryModel, reserveTokens?: number): boolean {
	const output = payload?.max_output_tokens ?? payload?.max_completion_tokens ?? payload?.max_tokens ?? payload?.generationConfig?.maxOutputTokens;
	const budget = destinationBudget(model, reserveTokens, output);
	const serialized = JSON.stringify(payload);
	return typeof serialized === "string" && Buffer.byteLength(serialized) <= budget.requestBytes &&
		estimateRecoveryTokens(serialized) <= budget.inputTokens;
}

/** Never carry usage for a different prefix into Pi's SDK output clamp. Leave
 * same-route replay blocks to that adapter, but never turn foreign thinking
 * (including a partial error response) into public transcript text. */
export function copyForDestination(messages: readonly any[], model: RecoveryModel, resetUsage = true): any[] {
	return messages.map(message => {
		if (message.role !== "assistant") return message;
		const usage = resetUsage ? { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } : message.usage;
		if (message.provider === model.provider && message.model === model.id && message.api === model.api)
			return resetUsage ? { ...message, usage } : message;
		const { responseId, diagnostics, deferred, ...rest } = message;
		const content = message.content.filter((b: any) => b.type !== "thinking").map((block: any) => {
			const { textSignature, thoughtSignature, ...publicBlock } = block;
			return publicBlock;
		});
		return { ...rest, content, usage };
	});
}

export interface DestinationSettings {
	protectedText: string;
	reserveTokens?: number;
	keepRecentTokens?: number;
}

export function fitsProtectedPrefix(model: RecoveryModel, settings: DestinationSettings): boolean {
	const budget = destinationBudget(model, settings.reserveTokens);
	return estimateRecoveryTokens(settings.protectedText) + 1024 < budget.inputTokens &&
		Buffer.byteLength(settings.protectedText) + 2048 < budget.requestBytes;
}

// Only contiguous, complete tool batches are eligible. A missing result is
// unknown effects, not evidence that a call failed or should be repeated.
function completeResults(messages: readonly any[]) {
	const eligible = new Set<number>();
	const seen = new Set<string>(), ambiguous = new Set<string>();
	let latestBatch = messages.length;
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		if (m.role !== "assistant" || m.stopReason !== "toolUse") continue;
		latestBatch = i;
		const calls = m.content.filter((block: any) => block.type === "toolCall");
		const expected = new Map<string, string>();
		for (const call of calls) {
			if (seen.has(call.id)) ambiguous.add(call.id);
			seen.add(call.id);
			expected.set(call.id, call.name);
		}
		let end = i + 1, successful = true;
		while (messages[end]?.role === "toolResult") {
			const result = messages[end++];
			if (typeof result.toolName !== "string" || expected.get(result.toolCallId) !== result.toolName ||
				result.isError !== false || result.nestedCalls?.complete === false ||
				result.nestedCalls?.calls?.some((c: any) => c.status !== "ok")) successful = false;
			expected.delete(result.toolCallId);
		}
		if (!successful || expected.size || end - i - 1 !== calls.length || end === messages.length) continue;
		for (let j = i + 1; j < end; j++) eligible.add(j);
	}
	for (const i of eligible) if (i > latestBatch || ambiguous.has(messages[i].toolCallId)) eligible.delete(i);
	return eligible;
}

function excerpt(message: any, id: string, archiveId: string) {
	const text = message.content.map((b: any) => b.text).join("\n");
	const reference = JSON.stringify({ id, archiveId });
	const head = text.slice(0, 128).replace(/[\uD800-\uDBFF]$/, "");
	const tail = text.slice(-256).replace(/^[\uDC00-\uDFFF]/, "");
	const { role, toolCallId, toolName, isError, timestamp } = message;
	return { role, toolCallId, toolName, isError, timestamp, content: [{ type: "text", text:
		`[Partial historical result. Verify the original with ma_history_read ${reference} before relying on it. Do not repeat attempted actions.]\n${head}\n…\n${tail}` }] };
}

type DestinationPlan = { kind: "blocked" } | { kind: "compact" } |
	{ kind: "full"; outputRoom: number; messages: any[] } |
	{ kind: "excerpt"; outputRoom: number; ids: string[]; render: (archiveId: string) => any[] };

/** Pure preview is also safe in session_before_compact, before Pi has added
 * the next prompt. Always re-plan on the actual outgoing messages. Never add
 * a message from the journal: it may have been removed by another extension. */
export function planDestination(messages: readonly any[], session: RecoveryProjectionSession, model: RecoveryModel,
	settings: DestinationSettings): DestinationPlan {
	if (!fitsProtectedPrefix(model, settings)) return { kind: "blocked" };
	const budget = destinationBudget(model, settings.reserveTokens);
	const copy = copyForDestination(messages, model);
	let tokens = estimateRecoveryTokens(settings.protectedText) + 1024;
	let bytes = Buffer.byteLength(settings.protectedText) + 2048;
	const sizes = copy.map(message => {
		// System messages are already charged in protectedText. Runtime-only
		// details (possibly very large) do not go to the model.
		if (message.role === "system") return { bytes: 0, tokens: 0 };
		const serialized = JSON.stringify(convertToLlm([message]).map(
			({ details, nestedCalls, diagnostics, usage, timestamp, provider, model, api, ...publicMessage }: any) => publicMessage));
		const size = { tokens: estimateRecoveryTokens(serialized), bytes: Buffer.byteLength(serialized) };
		tokens += size.tokens; bytes += size.bytes;
		return size;
	});
	if (tokens <= budget.inputTokens && bytes <= budget.requestBytes) return { kind: "full", messages: copy, outputRoom: budget.outputRoom(tokens) };
	let cutoff = copy.length, recent = 0;
	const keep = positive(settings.keepRecentTokens, 16000);
	while (cutoff && recent < keep) recent += sizes[--cutoff].tokens;
	const original = new Map<string, { id: string; message: any } | null>();
	for (const entry of session.buildSessionProjection!().entries) {
		const [m] = entry.messages;
		if (m?.role !== "toolResult" || entry.messages.length !== 1) continue;
		original.set(m.toolCallId, original.has(m.toolCallId) ? null : { id: entry.sourceEntry.id, message: m });
	}
	const refs = new Map<number, string>();
	for (const index of completeResults(copy)) {
		if (index >= cutoff || sizes[index].bytes < 2048) continue;
		const m = copy[index], source = original.get(m.toolCallId);
		if (!source || m.toolName.startsWith("ma_history_") ||
			m.content.some((b: any) => b.type !== "text") || source.message.timestamp !== m.timestamp ||
			source.message.toolName !== m.toolName || source.message.isError !== false ||
			JSON.stringify(source.message.content) !== JSON.stringify(m.content)) continue;
		const stub = JSON.stringify([excerpt(m, source.id, "0".repeat(64))]);
		const saved = sizes[index].tokens - estimateRecoveryTokens(stub);
		if (saved <= 0 || Buffer.byteLength(stub) >= sizes[index].bytes) continue;
		tokens -= saved; bytes -= sizes[index].bytes - Buffer.byteLength(stub);
		refs.set(index, source.id);
		// Leave space for another tool step if possible, but never require an
		// extra summary merely because the optional slack was not attained.
		if (tokens <= budget.inputTokens * 0.95 && bytes <= budget.requestBytes * 0.95) break;
	}
	if (tokens > budget.inputTokens || bytes > budget.requestBytes) return { kind: "compact" };
	return { kind: "excerpt", outputRoom: budget.outputRoom(tokens), ids: [...refs.values()], render: archiveId => copy.map((m, i) =>
		refs.has(i) ? excerpt(m, refs.get(i)!, archiveId) : m) };
}
