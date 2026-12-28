import assert from "node:assert/strict";
import { test } from "node:test";
import * as ai from "@earendil-works/pi-ai";
import { createDestinationHandoff } from "../recovery-handoff.ts";
import { fitsDestination } from "../recovery-window.ts";

const model = { provider: "openai-codex-account-2", id: "model", api: "openai-codex-responses", contextWindow: 272000,
	maxTokens: 128000, inputLimits: { maxRequestBytes: 950000 } };
const prompt = "x".repeat(640000);
const result = "y".repeat(114000);
const previous = { model: model.id, tools: [{ name: "read" }], input: [{ role: "user", content: prompt }] };
const full = { ...previous, input: [...previous.input, { role: "assistant", content: "ok" }, { role: "user", content: result }] };
const reply = { role: "assistant", api: model.api, model: model.id, provider: model.provider, stopReason: "toolUse",
	content: [{ type: "text", text: "ok" }], usage: { input: 10000, cacheRead: 115000, cacheWrite: 0, output: 100, totalTokens: 125100 } };
function fixture() {
	const messages: any[] = [{ role: "user", content: prompt, timestamp: 1 }];
	let generation = 1;
	const sessionManager = { getSessionId: () => "owned", getSessionFile: () => "original", getBranch: () => [],
		buildSessionProjection: () => ({ entries: messages.map((m, i) => ({ sourceEntry: { id: String(i) }, messages: [m] })) }) };
	const run = new AbortController();
	const ctx = { sessionManager, model, signal: run.signal };
	const handoff = createDestinationHandoff({ getSettings: () => ({ compaction: { reserveTokens: 48000 } }) } as any, () => true, () => generation);
	handoff.checkpoint(ctx);
	const request = () => {
		assert.equal(handoff.project(messages, ctx), undefined);
		return handoff.bind(model, { sessionId: "owned", signal: ctx.signal })!;
	};
	const extend = (response: any = reply) => {
		handoff.settle(response);
		messages.push(response, { role: "user", content: result, timestamp: 3 });
	};
	return { messages, ctx, run, handoff, request, extend, advance: () => generation++, cut: () => handoff.requiresCut(ctx, model) };
}

test("ordinary Codex: count a measured unchanged input once, charge the new suffix and retain every byte", () => {
	assert.equal(fitsDestination(full, model, 48000), false, "unmeasured requests stay conservative");
	const f = fixture();
	f.request()(previous, model); f.extend();
	assert.equal(f.cut(), false);
	assert.equal(f.handoff.pending(), false);
	const guard = f.request();
	assert.ok(guard.outputRoom && guard.outputRoom >= 32768 && guard.outputRoom < 128000);
	const body = { ...full, max_output_tokens: guard.outputRoom };
	const snapshot = JSON.stringify(body);
	guard(body, model);
	assert.equal(JSON.stringify(body), snapshot);
	for (const bad of [
		{ ...body, input: [{ role: "user", content: "z" + prompt.slice(1) }, ...full.input.slice(1)] },
		{ ...body, tools: [{ name: "edit" }] }, { ...body, previous_response_id: "foreign" },
		{ ...body, max_output_tokens: 128000 },
		{ ...body, input: [...body.input, { type: "reasoning", encrypted_content: "r".repeat(230000) }] },
	]) assert.throws(() => guard(bad, model), /destination admission/);
	f.run.abort(); assert.throws(() => guard(body, model), { name: "AbortError" });
});

test("ordinary Codex: compare journal to journal and request to request across context hooks", () => {
	for (const changed of ["none", "journal", "request", "wire"] as const) {
		const f = fixture();
		// An extension keeps a local RPC in the journal and moves an earlier
		// publication before the assistant. Neither changes on the next turn.
		const local = { role: "custom", customType: "fixture-rpc", content: "local", timestamp: 3 };
		const published = { ...local, customType: "fixture-contract", content: "rule" };
		f.messages.push(local, published);
		const project = () => {
			f.handoff.project([published, f.messages[0], ...f.messages.slice(3)], f.ctx);
			return f.handoff.bind(model, { sessionId: "owned", signal: f.ctx.signal })!;
		};
		project()(previous, model);
		f.extend();
		if (changed === "journal") local.content = "edited in place";
		assert.equal(f.cut(), changed === "journal", changed);
		if (changed === "journal") continue;
		if (changed === "request") published.content = "different after preflight";
		const guard = project();
		if (changed === "request") assert.throws(() => guard(full, model), /destination admission/);
		else if (changed === "wire") assert.throws(() => guard({ ...full, tools: [] }, model), /destination admission/);
		else guard(full, model);
	}
});

test("ordinary Codex: folding replaced system sections changes the estimate, not the prefix identity", () => {
	for (const edit of [false, true]) {
		const f = fixture();
		const system = (prompt: string) => ({ role: "system", content: "", timestamp: 1, sections: { prompt } });
		const old = system("a".repeat(190000));
		f.messages.unshift(old, system("active"));
		// Pi 0.85 cannot fold system sections. Refuse the synthetic view
		// rather than estimating from a guessed replacement prompt.
		if (!("getCurrentSystemMessage" in ai)) {
			assert.throws(f.request, /recovery_source:system_projection_unsupported/);
			assert.equal(f.handoff.bind(model, { sessionId: "owned", signal: f.ctx.signal }), undefined);
			return;
		}
		f.request()(previous, model); f.extend();
		if (edit) old.sections.prompt = "b".repeat(190000);
		assert.equal(f.cut(), edit);
		if (!edit) f.request()(full, model);
	}
});

test("ordinary Codex: a late response or changed budget/owner cannot renew credit", () => {
	for (const mode of ["before-reply", "after-reply", "new-file", "file-before-reply", "window", "zero", "checkpoint", "late-checkpoint", "cancelled"]) {
		const f = fixture();
		const admit = f.request();
		admit(previous, model);
		if (mode === "before-reply") f.advance();
		if (mode === "file-before-reply") f.ctx.sessionManager.getSessionFile = () => "replacement";
		if (mode === "late-checkpoint") f.handoff.checkpoint(f.ctx);
		if (mode === "cancelled") { f.run.abort(); f.ctx.signal = new AbortController().signal; }
		f.extend(mode === "zero" ? { ...reply, usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 } } : reply);
		if (mode === "after-reply") f.advance();
		if (mode === "new-file") f.ctx.sessionManager.getSessionFile = () => "replacement";
		if (mode === "checkpoint") f.handoff.checkpoint(f.ctx);
		if (mode === "window") f.ctx.model = { ...model, contextWindow: 265000 };
		assert.equal(f.handoff.requiresCut(f.ctx, f.ctx.model), true, mode);
		assert.throws(() => admit(previous, model));
	}
});

test("ordinary Codex: a journal, low or inconsistent usage, a changed prefix or a new owner cannot supply the measurement", () => {
	for (const mode of ["journal", "low", "bad-total", "error", "foreign", "edit", "epoch", "signal", "reset", "oversize"]) {
		const f = fixture();
		if (mode !== "journal") f.request()(previous, model);
		f.extend(mode === "low" ? { ...reply, usage: { ...reply.usage, cacheRead: 0, totalTokens: 10100 } } :
			mode === "bad-total" ? { ...reply, usage: { ...reply.usage, totalTokens: 1 } } :
			mode === "error" ? { ...reply, stopReason: "error" } : mode === "foreign" ? { ...reply, provider: "elsewhere" } : reply);
		if (mode === "edit") f.messages[0].content = "b" + prompt.slice(1);
		if (mode === "epoch") f.advance();
		if (mode === "signal") f.ctx.signal = new AbortController().signal;
		if (mode === "reset") { f.handoff.reset(); f.handoff.checkpoint(f.ctx); }
		if (mode === "oversize") f.messages.at(-1).content += "y".repeat(230000);
		assert.equal(f.cut(), true, mode);
	}
});
