import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createRecoveryArchives, RECOVERY_VIEW } from "../recovery-archive.ts";
import { copyForDestination, destinationBudget, fitsDestination, planDestination } from "../recovery-window.ts";

const large = { provider: "first", id: "large", api: "original", contextWindow: 1000000, maxTokens: 64000 };
const small = { provider: "second", id: "small", api: "next", contextWindow: 272000, maxTokens: 64000 };
const prefix = "prompt. ".repeat(26560);
const settings = { protectedText: prefix, reserveTokens: 48000, keepRecentTokens: 12000 };
const make = () => SessionManager.inMemory("/tmp/owned-handoff");
const supported = typeof (make() as any).buildSessionProjection === "function";

test("final destination admission budgets shared output, separate input and transport caps independently", () => {
	assert.equal(destinationBudget(small, 48000).inputTokens, 224000);
	const payload = { instructions: prefix, input: "result ".repeat(60000) };
	assert.ok(fitsDestination(payload, small, 48000));
	assert.ok(!fitsDestination({ ...payload, input: "x".repeat(1100000) }, small, 48000));
	assert.ok(fitsDestination({ ...payload, input: "x".repeat(1100000) }, large, 48000));
	assert.ok(!fitsDestination({ ...payload, max_output_tokens: 120000 }, small, 48000));
	assert.ok(!fitsDestination(payload, { ...small, maxInputTokens: 128000 }));
	assert.ok(!fitsDestination(payload, { ...small, inputLimits: { maxRequestBytes: 200000 } }));
	assert.ok(!fitsDestination({ input: "界".repeat(210000) }, small));
	assert.throws(() => destinationBudget({ contextWindow: NaN }), /unknown_or_small/);
});

function history() {
	const session = make();
	const ids: string[] = [];
	session.appendMessage({ role: "user", content: "Use v1", timestamp: 1 });
	for (let i = 0; i < 28; i++) {
		const toolCallId = `owned-${i}`;
		const call = { type: "toolCall", id: toolCallId, name: "read", arguments: { path: `log-${i}` }, thoughtSignature: "private-call" };
		session.appendMessage({ role: "assistant", provider: large.provider, model: large.id, api: large.api,
			content: [{ type: "thinking", thinking: "private-reasoning" }, { type: "text", text: "Noted", textSignature: "private-replay" },
				call, ...(i === 2 ? [{ ...call, id: "unknown-outcome" }] : [])], responseId: "private-id",
			stopReason: "toolUse", usage: { input: 430435, output: 1, totalTokens: 430436 }, timestamp: 2 + 2 * i } as any);
		ids.push(session.appendMessage({ role: "toolResult", toolName: "read", toolCallId, isError: i === 1,
			content: [{ type: "text", text: `BEGIN${i}` + "record ".repeat(6000) + `END${i}` }], timestamp: 3 + 2 * i }));
	}
	session.appendMessage({ role: "user", content: "v1 cancelled. Use v2; verify the unknown outcome before retrying.", timestamp: 80 });
	return { session, ids };
}

test("only complete older successful results are shortened; the request copy sheds foreign state and old usage", { skip: !supported }, () => {
	const { session, ids } = history();
	const messages = session.buildSessionContext().messages;
	const original = JSON.stringify(messages);
	const plan = planDestination(messages, session, small, settings);
	assert.equal(plan.kind, "excerpt");
	if (plan.kind !== "excerpt") return;
	assert.ok(plan.ids.includes(ids[0]) && !plan.ids.includes(ids[1]) && !plan.ids.includes(ids[2]));
	assert.ok(!plan.ids.includes(ids.at(-1)!));
	const request = plan.render("a".repeat(64));
	assert.equal(request.length, messages.length);
	assert.equal(request.filter(m => m.role === "user").length, 2);
	assert.ok(JSON.stringify(request).includes("v1 cancelled"));
	assert.ok(!JSON.stringify(request).includes("private-"));
	assert.ok(request.filter(m => m.role === "assistant").every(m => m.usage.totalTokens === 0 && m.usage.input === 0));
	assert.ok(fitsDestination({ instructions: prefix, messages: request }, small, 48000));
	assert.equal(planDestination(messages, session, large, settings).kind, "full");
	assert.equal(JSON.stringify(messages), original);
	const latest = [...messages, { role: "user", content: "new ".repeat(300000) }];
	assert.equal(planDestination(latest, session, small, settings).kind, "compact");
	assert.equal(planDestination(messages, session, { ...small, contextWindow: 64000 }, settings).kind, "blocked");
	const foreign = copyForDestination(messages, { ...large, api: "other" });
	assert.ok(!JSON.stringify(foreign).includes("private-"));
});

test("request-only references are readable on the current branch, reused and revoked on edit or departure", { skip: !supported }, () => {
	const { session, ids } = history();
	const archive = createRecoveryArchives(() => session);
	const append = (descriptor: unknown) => { session.appendCustomEntry(RECOVERY_VIEW, descriptor); };
	assert.throws(() => archive.cover([ids[0]], () => {}), /unavailable/);
	const id = archive.cover([ids[0]], append);
	session.appendMessage({ role: "user", content: "later", timestamp: 90 });
	assert.equal(archive.cover(ids, append), id);
	assert.equal(archive.list().items.length, 1);
	archive.close();
	const fresh = createRecoveryArchives(() => session);
	let text = "", offset: number | null = 0;
	do {
		const page = fresh.read(ids[0], offset, id);
		text += page.text; offset = page.nextOffset;
	} while (offset !== null);
	assert.equal(JSON.parse(text)[0].content[0].text, `BEGIN0${"record ".repeat(6000)}END0`);
	(session as any).appendContextEdit(ids[0], null);
	assert.throws(() => fresh.read(ids[0], 0, id), /source_unavailable/);
	assert.throws(() => fresh.cover([ids[0]], append), /unavailable/);
	session.branch(ids[1]);
	assert.equal(fresh.list().items.length, 0);
	assert.throws(() => fresh.read(ids[0], 0, id), /unknown_id/);
});
