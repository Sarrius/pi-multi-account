import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { planRetained } from "../recovery-semantic.ts";
import { createDestinationHandoff } from "../recovery-handoff.ts";
import { fitsDestination, planDestination } from "../recovery-window.ts";

const projection = { skip: !("buildSessionProjection" in SessionManager.prototype) };
const model = { id: "fixture", api: "openai-codex-responses", provider: "fixture",
	input: ["text", "image"], contextWindow: 272000, maxTokens: 128000 };
const settings = { protectedText: "s".repeat(128000), reserveTokens: 48000, keepRecentTokens: 30000, enabled: true };
const images = [181972, 380604].map(n => ({ type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgoA" + "A".repeat(n - 12) }));
const blocks = images.map(i => ({ type: "input_image", detail: "auto", image_url: "data:image/png;base64," + i.data }));
const prompt = { role: "user", content: "x".repeat(34000), timestamp: 1 } as const;
const usage = { input: 223759, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 223760,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

test("a long native summary still fits next to the latest two PNG results without changing any bytes", projection, () => {
	const session = SessionManager.inMemory("/tmp/pi-image-accounting");
	session.appendMessage(prompt);
	const firstKeptEntryId = session.appendMessage({ role: "assistant", api: model.api, provider: model.provider,
		model: model.id, timestamp: 2, stopReason: "toolUse", usage, content: [
			{ type: "thinking", thinking: "", thinkingSignature: "s".repeat(4350) },
			{ type: "toolCall", id: "pair", name: "read", arguments: {} },
		] });
	session.appendMessage({ role: "toolResult", toolCallId: "pair", toolName: "read", isError: false, timestamp: 3,
		content: [{ type: "text", text: "result".repeat(208) }, ...images] });
	const plan = planRetained({ firstKeptEntryId, tokensBefore: 225000, settings,
		fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		messagesToSummarize: [prompt], isSplitTurn: false, turnPrefixMessages: [] }, session, model, settings);
	assert.equal(plan.moved, 0);
	plan.checkResult("x".repeat(34000));
	const input = session.buildSessionContext().messages, snapshot = JSON.stringify(input);
	const next = planDestination(input, session, model, settings);
	assert.equal(next.kind, "full");
	// Old usage is reset on the outgoing copy; images, signatures and the journal stay intact.
	assert.equal(next.messages[1].usage.totalTokens, 0);
	assert.deepEqual(next.messages.map(m => m.content), input.map(m => "content" in m ? m.content : undefined));
	assert.equal(JSON.stringify(input), snapshot);
	assert.notEqual(planDestination(input, session, { ...model, inputLimits: { maxRequestBytes: 500000 } }, settings).kind, "full");
});

const wire = (input: unknown) => ({ instructions: settings.protectedText, input: [
	{ role: "user", content: [{ type: "input_text", text: prompt.content }] }, input,
], max_output_tokens: 128000 });

test("Responses PNGs consume vision tokens and full transport bytes for user, tool and custom tool outputs", () => {
	for (const item of [{ role: "user", content: blocks }, { type: "function_call_output", output: blocks },
		{ type: "custom_tool_call_output", output: blocks }]) {
		const request = wire(item), before = JSON.stringify(request), bytes = Buffer.byteLength(before);
		for (const api of ["openai-codex-responses", "openai-responses"]) {
			assert.ok(fitsDestination(request, { ...model, api, inputLimits: { maxRequestBytes: bytes } }, 48000));
			assert.ok(!fitsDestination(request, { ...model, api, inputLimits: { maxRequestBytes: bytes - 1 } }, 48000));
		}
		assert.equal(JSON.stringify(request), before);
		assert.ok(!fitsDestination(request, { ...model, maxInputTokens: 55000 }));
		assert.ok(!fitsDestination(request, { ...model, api: "unknown" }));
		assert.ok(!fitsDestination(request, { ...model, input: ["text"] }));
	}
});

test("a reloaded prompt can replace a checkpoint section; only the real final request can pass", projection, () => {
	const sessionManager = SessionManager.inMemory("/tmp/pi-checkpoint-sections");
	const old = "OLD".repeat(125000), current = "NEW".repeat(125000);
	const ctx = { model, sessionManager, getSystemPrompt: () => current };
	const handoff = createDestinationHandoff({ getSettings: () => ({ compaction: settings }) } as any, () => true, () => 0);
	const system = (value: string) => ({ role: "system", content: "", sections: { prompt: value }, timestamp: 1 });
	const messages = [system(old), prompt, system(current), { role: "user", content: images, timestamp: 2 }];
	handoff.begin(ctx, model);
	const projected = handoff.project(messages, ctx);
	assert.deepEqual(projected?.messages, messages, "preview never rewrites the original system updates");
	const admit = handoff.bind(model, { sessionId: sessionManager.getSessionId() })!;
	assert.equal(admit.outputRoom, 32768);
	const input = [{ role: "user", content: blocks }];
	admit({ input, instructions: current, max_output_tokens: admit.outputRoom }, model);
	assert.throws(() => admit({ input, instructions: old + current, max_output_tokens: admit.outputRoom }, model), /destination admission/);
	assert.throws(() => admit({ input, instructions: current, max_output_tokens: 190000 }, model), /destination admission/);
	assert.equal(handoff.project([...messages, { role: "user", content: "x".repeat(500000) }], ctx), undefined);
	assert.throws(() => admit({ input }, model), /destination changed/);
});

test("image-shaped text, foreign fields, unsupported data and post-hook additions still consume the text budget", () => {
	for (const item of [
		{ type: "function_call_output", output: JSON.stringify(blocks) },
		{ role: "assistant", content: blocks }, { type: "function_call", arguments: blocks },
		{ role: "user", content: [{ type: "input_text", text: JSON.stringify(blocks) }] },
		{ role: "user", content: blocks.map(b => ({ ...b, image_url: b.image_url.replace("image/png", "text/plain") })) },
		{ role: "user", content: blocks.map(b => ({ ...b, image_url: b.image_url + "!!!!" })) },
		{ role: "user", content: blocks.map(b => ({ ...b, detail: "original" })) },
		{ role: "user", content: blocks, extra: "x".repeat(610000) },
	]) assert.equal(fitsDestination(wire(item), model, settings.reserveTokens), false);
	const fake = [{ role: "user", content: [{ type: "text", text: JSON.stringify(images) }] }];
	assert.equal(planDestination(fake, SessionManager.inMemory("/tmp/pi-image-text"), model, { ...settings, protectedText: "s".repeat(195000) }).kind, "compact");
});
