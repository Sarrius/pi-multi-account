import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "ma-local-queue-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_OFFLINE = "1";
process.env.PI_NO_LOCAL_LLM = "1";
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
const { default: multiAccount } = await import("../index.ts");
const supported = typeof (SessionManager.inMemory(dir) as any).buildSessionProjection === "function";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const model = { provider: "deepseek", id: "local-fixture", name: "Offline only", api: "offline-queue", baseUrl: "http://127.0.0.1:1",
	input: ["text" as const], reasoning: false, contextWindow: 64000, maxTokens: 4096, cost };
after(() => rmSync(dir, { recursive: true, force: true }));

for (const queued of ["followUp", "steer", "none"] as const) test(`native Pi summary: ${queued} at a completed answer`, { skip: !supported }, async () => {
	const realFetch = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error("external requests forbidden"); };
	writeFileSync(join(dir, "provider-failover.json"), JSON.stringify({ childProxy: false, showUsage: false, autoDiscoverModels: false,
		contextGuard: false, followLastSuccessfulModel: false, includeCursor: false, continueAfterCompaction: true }));
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ deepseek: { type: "api_key", key: "synthetic-only" } }));
	const calls: string[] = [], errors: unknown[] = [];
	let session: any, cuts = 0, summaries = 0;
	const manager = SessionManager.inMemory(dir);
	manager.appendMessage({ role: "user", content: "prior context ".repeat(300), timestamp: 1 });
	manager.appendMessage({ role: "assistant", api: model.api, model: model.id, provider: model.provider, timestamp: 2,
		content: [{ type: "text", text: "Already answered" }], stopReason: "stop",
		usage: { input: 10, output: 2, totalTokens: 12, cacheRead: 0, cacheWrite: 0, cost } });
	const settings = SettingsManager.inMemory({ packages: [], compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 64 },
		retry: { enabled: false }, ...({ cacheWarming: "off" } as Record<string, unknown>) });
	const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: settings, noExtensions: true, noSkills: true,
		noPromptTemplates: true, noContextFiles: true, extensionFactories: [async pi => { await multiAccount(pi); }, (pi: any) => {
			pi.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, apiKey: "synthetic-only", models: [model], streamSimple: (_m: any, context: any) => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const last = context.messages.filter((m: any) => m.role === "user").at(-1);
					const input = JSON.stringify(last?.content ?? "");
					const summary = JSON.stringify(context).includes("You are a context summarization assistant");
					if (summary) summaries++;
					else calls.push(input.includes("OWNER_NEW") ? "new" : input.includes("OWNER_ORIGINAL") ? "original" : "unexpected");
					const totalTokens = !summary && calls.length === 1 ? 63500 : 20;
					const message: any = { role: "assistant", model: model.id, api: model.api, provider: model.provider, stopReason: "stop", timestamp: Date.now(),
						content: [{ type: "text", text: summary ? "GENERATED_HISTORY" : "Already completed" }], usage: { input: totalTokens - 1, output: 1, totalTokens, cacheRead: 0, cacheWrite: 0, cost } };
					stream.push({ type: "done", reason: "stop", message }); stream.end(message);
				}); return stream;
			} });
			pi.on("session_before_compact", async () => {
				if (queued !== "none") await session.prompt("OWNER_NEW: do not do the previous work again.", { streamingBehavior: queued });
			});
			pi.on("session_compact", (e: any) => { if (!e.compactionEntry.details?.multiAccountLocalV1 && e.compactionEntry.summary.includes("GENERATED_HISTORY")) cuts++; });
			pi.on("session_compact_failed", (e: any) => { errors.push(e.errorMessage ?? "cancelled"); });
		}] });
	try {
		await loader.reload();
		const result = await createAgentSession({ cwd: dir, agentDir: dir, sessionManager: manager, settingsManager: settings,
			resourceLoader: loader, model, thinkingLevel: "off" });
		session = result.session;
		await session.bindExtensions({ mode: "print", onError: (e: unknown) => errors.push(e) });
		await session.prompt("OWNER_ORIGINAL: " + "old context ".repeat(500));
		await session.waitForIdle();
		assert.deepEqual(errors, []);
		assert.ok(summaries >= 1, "Pi's summary request must reach the model");
		assert.equal(cuts, 1, JSON.stringify({calls, model: session.model?.id, tail: session.messages.at(-1)?.errorMessage, entries:manager.getBranch().map((e:any)=>[e.type,e.message?.role,e.message?.usage?.totalTokens])}));
		assert.deepEqual(calls, queued === "none" ? ["original"] : ["original", "new"], "no premature or generic replay turn");
	} finally {
		if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
		globalThis.fetch = realFetch;
	}
});
