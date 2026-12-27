import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createRecoveryArchives } from "../recovery-archive.ts";
import { prepareLocalRecovery } from "../recovery-local.ts";

const make = () => SessionManager.inMemory("/tmp/owned-local-cut") as SessionManager & {
	appendContextEdit(targetId: string, replacement: { content: string } | null): string;
};
const options = { skip: typeof (make() as any).buildSessionProjection !== "function" };
const destination = { contextWindow: 200000, maxTokens: 32768, provider: "smaller", id: "local-test" };
const usage = { input: 999999, cacheRead: 0, cacheWrite: 0, totalTokens: 1000000, output: 1,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function fixture() {
	const session = make();
	const archives = createRecoveryArchives(() => session);
	const user = (content: string) => session.appendMessage({ role: "user", content, timestamp: Date.now() });
	const assistant = (ids: string[] = []) => session.appendMessage({ role: "assistant", model: "wide", api: "openai-responses", provider: "source",
		stopReason: ids.length ? "toolUse" : "stop", usage, timestamp: Date.now(), content: [{ type: "thinking", thinking: "PRIVATE_STATE" },
			{ type: "text", text: "Assistant evidence only" }, ...ids.map(id => ({ type: "toolCall" as const, id, name: "owned", arguments: { target: id } }))] });
	const receipt = (id: string, text: string, isError = false) => session.appendMessage({ role: "toolResult", toolName: "owned", toolCallId: id, timestamp: Date.now(),
		isError, details: { hidden: "INTERNAL_NOTE" }, content: [{ type: "text", text }] });
	const prepare = (overrides: Partial<Parameters<typeof prepareLocalRecovery>[0]> = {}) => prepareLocalRecovery({
		archives, destination, getSession: () => session, isCurrent: () => true, protectedText: "protected ".repeat(1000), reserveTokens: 48000, ...overrides });
	const commit = (result: ReturnType<typeof prepare>) => {
		const anchor = result.firstKept ?? session.appendCustomEntry("local-anchor", {});
		assert.ok(result.isCurrent());
		session.appendCompaction(result.summary, anchor, 1000000, result.details, true);
		archives.committed(result.descriptor.archiveId);
	};
	return { session, archives, user, assistant, receipt, prepare, commit };
}

test("local recovery: prior system+summary, owner correction and original receipts survive repeated cuts without recursive growth", options, () => {
	const f = fixture();
	f.session.appendMessage({ role: "system", content: "OLD_LOADOUT", timestamp: 1 } as any);
	f.session.appendCompaction("Original goal and constraints" + "details ".repeat(30000), f.session.appendCustomEntry("prior", {}), 900000);
	f.user("Cancel old mapping; use GREEN-7. Do not replay the transfer.");
	f.assistant(["effect-1", "uncertain-2"]);
	const id = f.receipt("effect-1", "ORIGINAL_RECEIPT" + "x".repeat(300000));
	f.receipt("uncertain-2", "unknown outcome", true);
	for (let i = 0; i < 5; i++) {
		const result = f.prepare();
		assert.equal(result.firstKept, undefined, "never orphan the second result");
		assert.match(result.summary, /Original goal and constraints/);
		assert.equal(result.summary.split("GREEN-7").length, 2);
		assert.match(result.summary, /effect-1 returned/);
		assert.match(result.summary, /uncertain-2 error\/unknown/);
		assert.equal(result.summary.split("Local working set").length, 2);
		assert.doesNotMatch(result.summary, /OLD_LOADOUT|PRIVATE_STATE|INTERNAL_NOTE/);
		assert.ok(Buffer.byteLength(result.summary) < 40000);
		f.commit(result);
		f.assistant([`attempt-${i}`]); f.receipt(`attempt-${i}`, "y".repeat(120000));
	}
	assert.ok(f.archives.read(id).text.includes("ORIGINAL_RECEIPT"), "a fresh cache must reconstruct the old archive");
});

test("local recovery preserves the assistant stop boundary even under a tiny keepRecentTokens: Pi drains follow-ups before another request", options, () => {
	const f = fixture();
	f.user("owner task"); f.assistant(["once"]); f.receipt("once", "returned");
	const end = f.assistant();
	const r = f.prepare({ keepRecentTokens: 1 });
	assert.equal(r.firstKept, end);
	f.commit(r);
	assert.equal(f.session.buildSessionContext().messages.at(-1)?.role, "assistant");
});

test("local recovery keeps a native tool batch together and doesn't copy the retained suffix into the index", options, () => {
	const f = fixture();
	f.user("superseded"); f.assistant(["prior"]); f.receipt("prior", "z".repeat(180000));
	const latest = f.user("OWNER_STOP"); f.assistant(["one", "two"]); f.receipt("one", "one-result"); f.receipt("two", "two-result");
	const result = f.prepare();
	assert.equal(result.firstKept, latest); assert.equal(result.retained, 4);
	assert.doesNotMatch(result.summary, /OWNER_STOP|one-result|two-result/);
	f.commit(result);
	assert.deepEqual(f.session.buildSessionContext().messages.slice(-4).map(m => m.role), ["user", "assistant", "toolResult", "toolResult"]);
	assert.equal(JSON.stringify(f.session.buildSessionContext().messages).split("OWNER_STOP").length, 2);
});

test("local recovery: no invented tool success or controller replay, and edits/ownership fence the cut", options, () => {
	const f = fixture();
	const id = f.user("Old redacted order"); f.session.appendContextEdit(id, { content: "VERIFY_FIRST" });
	f.session.appendCustomMessageEntry("multi-account:handoff", "TRANSIENT_WAKE", true);
	f.session.appendCustomMessageEntry("delegation-broker-wake", "job-id with unread report", true);
	f.assistant(["payment-unknown"]);
	const r = f.prepare();
	assert.match(r.summary, /VERIFY_FIRST/); assert.match(r.summary, /job-id with unread report/);
	assert.match(r.summary, /attempt owned payment-unknown/); assert.match(r.summary, /UNKNOWN/);
	assert.doesNotMatch(r.summary, /payment-unknown returned|TRANSIENT_WAKE|Old redacted order/);
	assert.equal(f.archives.list().items.length, 0);
	f.session.appendContextEdit(id, null); assert.equal(r.isCurrent(), false);
	assert.throws(() => f.prepare({ isCurrent: () => false }), /stale/);
});

test("local recovery won't discard a fitting large user correction just to respect an optional index target", options, () => {
	const f = fixture();
	f.user("old"); f.assistant();
	const correction = "НЕ виконувати без перевірки. ".repeat(2450);
	f.user(correction); f.assistant(["large"]); f.receipt("large", "x".repeat(400000));
	const r = f.prepare();
	assert.equal(JSON.parse(r.summary).records.find((v: any) => v.role === "user" && v.text !== "old").text, correction);
	assert.match(r.summary, /large returned/);
});

test("a tool call is not a final answer: pending instructions survive a later steer and another cut", options, () => {
	const f = fixture();
	const pending = "Do not publish. " + "x".repeat(130000);
	f.user(pending); f.assistant(["active"]); f.receipt("active", "ok");
	f.user("Also verify the index.");
	for (let i = 0; i < 2; i++) {
		const result = f.prepare();
		assert.ok(JSON.parse(result.summary).records.some((r: any) => r.role === "user" && r.text === pending));
		f.commit(result);
		f.assistant(["local-check"]); f.receipt("local-check", "complete");
	}
});

test("local recovery never quotes an old approval over a missing later correction", options, () => {
	const f = fixture();
	f.user("OLDER_APPROVAL"); f.assistant();
	const id = f.user("CANCEL_APPROVAL " + "a".repeat(450000)); f.assistant();
	f.user("What is the status?"); f.assistant(["huge"]); f.receipt("huge", "x".repeat(200000));
	const r = f.prepare();
	assert.doesNotMatch(r.summary, /OLDER_APPROVAL/);
	assert.ok(r.summary.includes(id), "the omitted correction must be cited");
	assert.match(r.summary, /What is the status/);
});

test("required images use a fitting intact native suffix, never a text placeholder or an orphaned tool result", options, () => {
	const f = fixture();
	f.user("first request"); f.assistant();
	const id = f.session.appendMessage({ role: "user", timestamp: 3, content: [
		{ type: "text", text: "OWNER_IMAGE" }, { type: "image", mimeType: "image/png", data: "AAAA".repeat(18500) }] });
	f.assistant(["check"]); f.receipt("check", "returned");
	const r = f.prepare({ keepRecentTokens: 128 });
	assert.equal(r.firstKept, id);
	assert.doesNotMatch(r.summary, /OWNER_IMAGE|AAAA|image not shown/);
	f.commit(r);
	assert.deepEqual(f.session.buildSessionContext().messages.slice(-3).map(m => m.role), ["user", "assistant", "toolResult"]);
	f.assistant(["huge"]); f.receipt("huge", "x".repeat(500000));
	assert.throws(() => f.prepare(), /required_image_exceeds_budget/);
});

test("local recovery fails closed for genuinely unfit mandatory input or tools; no partial archive", options, () => {
	const f = fixture();
	f.user("Recent owner direction"); f.user("x".repeat(2000000));
	assert.throws(() => f.prepare(), /required_user_exceeds_budget/);
	assert.throws(() => f.prepare({ protectedText: "q".repeat(900000) }), /protected_context_exceeds_budget/);
	assert.equal(f.archives.list().items.length, 0);
	assert.equal(f.session.getBranch().filter(e => e.type === "compaction").length, 0);
});
