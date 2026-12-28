import { createHash } from "node:crypto";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import type { RecoveryProjectionSession } from "./recovery-session.ts";

export interface RecoveryModel {
	provider?: string;
	id?: string;
	api?: string;
	input?: readonly string[];
	contextWindow?: number;
	maxTokens?: number;
	maxInputTokens?: number;
	inputLimits?: { maxRequestBytes?: number };
}

const positive = (value: number | undefined, fallback: number) =>
	Number.isSafeInteger(value) && value! > 0 ? value! : fallback;

const TEXT_UNITS_PER_TOKEN = 3.25;

/** Local estimate, not a tokenizer. Allow less than Pi's 3.5 chars/token for
 * code/JSON, with extra weight for multibyte text. Count the serialized shape
 * again after provider and extension transformations. */
export function estimateRecoveryTokens(text: string): number {
	const bytes = Buffer.byteLength(text);
	return Math.ceil((bytes + (bytes - text.length)) / TEXT_UNITS_PER_TOKEN);
}

// The transport limit counts the exact JSON, including every Base64 byte.
// Vision inputs are not tokenized as that text. Only recognize Pi image
// blocks in the preview and the corresponding typed Responses input fields
// on the final wire. Never discount a data URI in text, tools or arguments.
const IMAGE_TOKENS = 4096; // conservative planning allowance vs Pi's ~1200; not a tokenizer
function inputTokens(serialized: string, model: RecoveryModel, preview: boolean) {
	let tokens = estimateRecoveryTokens(serialized);
	if ((model.api !== "openai-codex-responses" && model.api !== "openai-responses") ||
		!Array.isArray(model.input) || !model.input.includes("image") ||
		!serialized.includes(preview ? '"type":"image"' : '"type":"input_image"')) return tokens;
	// Inspect exactly what was serialized, not a second read of live payload
	// getters, and leave all wrapper bytes and unrelated properties charged.
	const json = JSON.parse(serialized);
	const items = preview ? json : json?.input;
	if (!Array.isArray(items)) return tokens;
	for (const item of items) {
		const user = item?.role === "user" && (item.type === undefined || item.type === "message");
		const tool = item?.type === "function_call_output" || item?.type === "custom_tool_call_output";
		const parts = preview ? (user || item?.role === "toolResult" ? item.content : undefined) :
			user ? item.content : tool ? item.output : undefined;
		if (!Array.isArray(parts)) continue;
		for (const part of parts) {
			let data: string;
			if (preview) {
				if (part?.type !== "image" || typeof part.data !== "string" || typeof part.mimeType !== "string" ||
					!/^image\/(png|jpeg|webp|gif)$/.test(part.mimeType)) continue;
				data = part.data;
			} else {
				if (part?.type !== "input_image" || typeof part.image_url !== "string" ||
					(part.detail !== "auto" && part.detail !== "low")) continue;
				const header = /^data:image\/(png|jpeg|webp|gif);base64,/.exec(part.image_url);
				if (!header) continue;
				data = part.image_url.slice(header[0].length);
			}
			if (data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) continue;
			tokens += IMAGE_TOKENS - Math.floor(data.length / TEXT_UNITS_PER_TOKEN);
		}
	}
	return tokens;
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
		output,
		inputTokens: Math.max(0, Math.min(positive(model.maxInputTokens, window) - margin, window - reserve)),
		// A separate memory/transport bound, never a conversion of contextWindow to bytes.
		requestBytes: Math.min(16 * 1024 * 1024, positive(model.inputLimits?.maxRequestBytes, Infinity)),
		// Some SDKs default to the entire model output cap, then clamp using a
		// different input estimate. Leave room for framing, but preserve the
		// output allowance we planned for. Never raise a smaller caller cap.
		outputRoom: (input: number) => Math.max(output, window - margin - Math.ceil(input * 1.05)),
	};
}

// A measurement comes only from a successful response in this run. The
// journal, transformed projection and provider body each have their own
// prefix. The journal is a preflight hint only, never dispatch authority.
type Prefix = { count: number; digest: string };
export type CodexSample = { journal?: Prefix; projection?: Prefix; wire?: Prefix & { tokens: number } };
export type CodexMeasurement = { journal?: Prefix; projection: Prefix; wire: Prefix; credit: number };
export type CodexMeter = { sample: CodexSample; previous?: CodexMeasurement };

export function measureCodexInput(sample: CodexSample, usage: any): CodexMeasurement | undefined {
	const { projection, wire } = sample;
	if (!projection || !wire || !usage || ![usage.input, usage.cacheRead, usage.cacheWrite, usage.output, usage.totalTokens]
		.every(n => Number.isSafeInteger(n) && n >= 0)) return;
	const input = usage.input + usage.cacheRead + usage.cacheWrite;
	// Do not extrapolate a compression ratio to new data. Reject implausibly
	// low counters and keep headroom on top of the reported *whole* input.
	if (usage.output < 1 || input + usage.output !== usage.totalTokens || input < wire.tokens / 2) return;
	const credit = wire.tokens - Math.ceil(input * 1.08) - 2048;
	if (credit > 0) return { journal: sample.journal, projection, wire, credit };
}

function codexWireCredit(serialized: string, model: RecoveryModel, tokens: number, meter: CodexMeter) {
	const body = JSON.parse(serialized);
	if (body?.model !== model.id || !Array.isArray(body.input) || !body.input.length || "previous_response_id" in body) return 0;
	const { input, max_output_tokens, ...envelope } = body;
	const digest = (count: number) => createHash("sha256").update(JSON.stringify([envelope, input.slice(0, count)])).digest("hex");
	meter.sample.wire = { count: input.length, digest: digest(input.length), tokens };
	const prior = meter.previous;
	return prior && input.length > prior.wire.count && digest(prior.wire.count) === prior.wire.digest ? prior.credit : 0;
}

export function fitsDestination(payload: any, model: RecoveryModel, reserveTokens?: number, meter?: CodexMeter): boolean {
	const output = payload?.max_output_tokens ?? payload?.max_completion_tokens ?? payload?.max_tokens ?? payload?.generationConfig?.maxOutputTokens;
	const budget = destinationBudget(model, reserveTokens, output);
	const serialized = JSON.stringify(payload);
	if (typeof serialized !== "string" || Buffer.byteLength(serialized) > budget.requestBytes) return false;
	const tokens = inputTokens(serialized, model, false);
	const credit = meter && model.api === "openai-codex-responses" ? codexWireCredit(serialized, model, tokens, meter) : 0;
	return tokens - credit <= budget.inputTokens;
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
	transcriptText?: string;
	/** Estimate only: a folded retry must still compare the original system updates. */
	foldedTranscriptText?: string;
	reserveTokens?: number;
	keepRecentTokens?: number;
}

function protectedSize({ protectedText, transcriptText: original, foldedTranscriptText }: DestinationSettings) {
	const transcriptText = foldedTranscriptText ?? original ?? "";
	// These are alternative representations of the same prefix, not two prompts.
	return {
		tokens: Math.max(estimateRecoveryTokens(protectedText), estimateRecoveryTokens(transcriptText)) + 1024,
		bytes: Math.max(Buffer.byteLength(protectedText), Buffer.byteLength(transcriptText)) + 2048,
	};
}

export function fitsProtectedPrefix(model: RecoveryModel, settings: DestinationSettings): boolean {
	const budget = destinationBudget(model, settings.reserveTokens);
	const prefix = protectedSize(settings);
	return prefix.tokens < budget.inputTokens && prefix.bytes < budget.requestBytes;
}

const projectionHash = (settings: DestinationSettings) =>
	createHash("sha256").update(JSON.stringify([settings.protectedText, settings.transcriptText]));
function serializeProjected(message: any) {
	return JSON.stringify(convertToLlm([message]).map(
		({ details, nestedCalls, diagnostics, usage, timestamp, provider, model, api, ...publicMessage }: any) => publicMessage));
}

// Record the same public representation used by the early budget vote,
// independently of what context hooks removed, inserted or repositioned.
export function journalPrefix(messages: readonly any[], model: RecoveryModel, settings: DestinationSettings): Prefix | undefined {
	const hash = projectionHash(settings);
	let count = 0;
	for (const m of copyForDestination(messages, model)) {
		if (m.role === "system") continue;
		hash.update(serializeProjected(m));
		count++;
	}
	if (count) return { count, digest: hash.digest("hex") };
}

type DestinationPlan = { kind: "blocked" } | { kind: "compact" } |
	{ kind: "full"; outputRoom: number; messages: any[]; remainingTokens: number; remainingBytes: number };

/** Pure preview is also safe in session_before_compact, before Pi has added
 * the next prompt. Always re-plan on the actual outgoing messages. Never add
 * a message from the journal: it may have been removed by another extension. */
export function planDestination(messages: readonly any[], _session: RecoveryProjectionSession, model: RecoveryModel,
	settings: DestinationSettings, meter?: CodexMeter): DestinationPlan {
	const budget = destinationBudget(model, settings.reserveTokens);
	let { tokens, bytes } = protectedSize(settings);
	if (tokens >= budget.inputTokens || bytes >= budget.requestBytes) return { kind: "blocked" };
	const copy = copyForDestination(messages, model);
	const hash = meter && projectionHash(settings);
	const prior = meter?.previous;
	let count = 0, credit = 0;
	for (const message of copy) {
		// System messages are already charged in protectedText. Runtime-only
		// details (possibly very large) do not go to the model.
		if (message.role === "system") continue;
		const serialized = serializeProjected(message);
		bytes += Buffer.byteLength(serialized);
		if (bytes > budget.requestBytes) return { kind: "compact" };
		tokens += inputTokens(serialized, model, true);
		hash?.update(serialized);
		count++;
		if (prior && count === prior.projection.count && hash?.copy().digest("hex") === prior.projection.digest)
			credit = prior.credit;
		if (tokens > budget.inputTokens + (prior?.credit ?? 0)) return { kind: "compact" };
	}
	if (tokens - credit > budget.inputTokens) return { kind: "compact" };
	if (meter && !credit) meter.previous = undefined;
	if (meter && hash && count) meter.sample.projection = { count, digest: hash.digest("hex") };
	// A measured prefix can postpone a cut, never enlarge the requested output.
	return { kind: "full", messages: copy, outputRoom: budget.outputRoom(tokens),
		remainingTokens: budget.inputTokens - tokens + credit, remainingBytes: budget.requestBytes - bytes };
}
