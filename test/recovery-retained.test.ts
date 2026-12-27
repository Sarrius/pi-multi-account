import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { planRetained } from "../recovery-semantic.ts";

const projection = { skip: !("buildSessionProjection" in SessionManager.prototype) };
const route = { provider: "fixture", id: "test", api: "openai-codex-responses" as const,
	contextWindow: 200000, maxTokens: 8192, inputLimits: { maxRequestBytes: 75000 } };
const settings = { enabled: true, keepRecentTokens: 30000, reserveTokens: 48000, protectedText: "" };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

test("a host without an edited projection must not plan a cut from raw history", () => {
	const { session, p } = batch();
	const legacy = { getSessionId: () => session.getSessionId(), getLeafId: () => session.getLeafId(),
		getBranch: () => assert.fail("must not fall back to raw entries") };
	assert.throws(() => planRetained(p, legacy, route, settings), /projection_unsupported/);
});

function batch(resultIds: string[] = ["b", "a"], bytes = 82000) {
	const session = SessionManager.inMemory("/tmp/retained-fixture");
	const task = { role: "user" as const, content: "WORK", timestamp: 1 };
	session.appendMessage(task);
	const firstKeptEntryId = session.appendMessage({ role: "assistant", stopReason: "toolUse", timestamp: 2,
		provider: route.provider, api: route.api, model: route.id, usage, content: [
			{ type: "thinking", thinking: "", thinkingSignature: "s".repeat(bytes) },
			{ type: "toolCall", name: "read", arguments: { path: "readme" }, id: "a" },
			{ type: "toolCall", name: "codemode", arguments: {}, id: "b" },
		] });
	for (const id of resultIds) session.appendMessage({ role: "toolResult", toolCallId: id, toolName: id === "a" ? "read" : "codemode",
		content: [{ type: "text", text: id }], timestamp: 3, isError: false,
		...(id === "b" ? { nestedCalls: { complete: true, calls: [{ name: "edit", id: "nested", status: "ok" as const, arguments: { path: "script" } }] } } : {}) });
	const p: Parameters<typeof planRetained>[0] = { firstKeptEntryId, messagesToSummarize: [], isSplitTurn: true,
		turnPrefixMessages: [task], settings, tokensBefore: 156000, previousSummary: "EARLIER",
		fileOps: { read: new Set(["old"]), written: new Set(), edited: new Set() } };
	return { session, p };
}

test("a byte-limited cut preserves a trailing broker wake and consecutive owner changes", projection, () => {
	const { session, p } = batch();
	const wake = session.appendCustomMessageEntry("delegation-broker-wake", "READY", false);
	for (const content of ["CANCEL", "NOW WAIT"]) session.appendMessage({ role: "user", content, timestamp: 5 });
	const { preparation, checkResult } = planRetained(p, session, route, settings);
	assert.equal(preparation.firstKeptEntryId, wake);
	assert.equal(preparation.previousSummary, "EARLIER");
	assert.equal(preparation.isSplitTurn, false);
	assert.deepEqual(preparation.messagesToSummarize.map(m => m.role), ["user", "assistant", "toolResult", "toolResult"]);
	assert.deepEqual([...preparation.fileOps.read], ["old", "readme"]);
	assert.deepEqual([...preparation.fileOps.edited], ["script"]);
	assert.deepEqual([...p.fileOps.read], ["old"]);
	assert.deepEqual([...p.fileOps.edited], []);
	checkResult("OK");
	assert.throws(() => checkResult("x".repeat(76000)), /retained_context_exceeds_budget/);
});

test("an unresolved batch, stray result or indivisible last batch cannot be cut away", projection, () => {
	for (const ids of [["a"], ["b", "b"], ["unexpected", "a"], ["b", "a"]]) {
		const { session, p } = batch(ids);
		if (ids.join() !== "b,a") session.appendMessage({ role: "user", content: "WAIT", timestamp: 5 });
		assert.throws(() => planRetained(p, session, route, settings), /retained_context_exceeds_budget/);
	}
});

test("healthy boundaries stay native; a large pending instruction is never summarized to pass admission", projection, () => {
	const { session, p } = batch(undefined, 4000);
	const ok = planRetained(p, session, route, settings);
	assert.equal(ok.preparation, p);
	assert.equal(ok.tight, false);
	session.appendMessage({ role: "user", content: "x".repeat(76000), timestamp: 5 });
	assert.throws(() => planRetained(p, session, route, settings), /required_input_exceeds_budget/);
});

test("a checkpoint must budget for the projected system even if the extension prompt estimate is short", projection, () => {
	const { session, p } = batch(undefined, 26000);
	session.appendMessage({ role: "system", content: "x".repeat(51000), timestamp: 4 } as unknown as Parameters<typeof session.appendMessage>[0]);
	const owner = session.appendMessage({ role: "user", content: "EDIT", timestamp: 5 });
	const plan = planRetained(p, session, route, settings);
	assert.equal(plan.preparation.firstKeptEntryId, owner);
	plan.checkResult("SUMMARY");
});
