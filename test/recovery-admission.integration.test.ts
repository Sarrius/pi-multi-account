// A resumed, managed session can have small SDK usage but a large serialized request.
// Require this integration on the host overlay; stock Pi has no session_request_budget hook.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { summaryTransport } from "./fixtures/summary-transport.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-admission-test-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_OFFLINE = "1";
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
const { getApiProvider, registerApiProvider } = await import("@earendil-works/pi-ai/compat");
const { default: multiAccount } = await import("../index.ts");
const { createRecoveryArchives, RECOVERY_DETAIL } = await import("../recovery-archive.ts");
const { fitsDestination } = await import("../recovery-window.ts");
const { createDestinationHandoff } = await import("../recovery-handoff.ts");
const { recoveryProviderAPI } = await import("../recovery-provider.ts");
const { createPayloadStream } = await import("../provider-payload-stream.ts");
const projection = { skip: !("buildSessionProjection" in SessionManager.prototype) };
const goalEntry = process.env.PI_GOAL_TEST_ENTRY;
const provider = "openai-codex-account-2", api = "openai-codex-responses" as const, id = "gpt-6-sol";
const alternate = process.env.PI_TEST_EXACT_SUMMARY === "1" ? "openai-codex-account-3" : undefined;
const providers = alternate ? [provider, alternate] : [provider];
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { input: 1234, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1235, cost: { ...cost, total: 0 } };
const model = { provider, id, api, name: id, baseUrl: alternate ? "https://chatgpt.com/backend-api" : "http://127.0.0.1:1", reasoning: false, input: ["text" as const],
	cost, contextWindow: 128000, maxTokens: 32768 };
const write = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value));
write("auth.json", Object.fromEntries(providers.map(p => [p, { type: "oauth", access: "fixture-" + p, refresh: "not-used", accountId: "fixture-" + p, expires: 4102444800000 }])));
write("models.json", { providers: Object.fromEntries(providers.map(p => [p, { modelOverrides: { [id]: { contextWindow: model.contextWindow, maxTokens: model.maxTokens } } }])) });
write("provider-failover.json", { childProxy: false, autoDiscoverModels: false, showUsage: false, onlyActive: false,
	followLastSuccessfulModel: false, includeCursor: false, includeOtherProviders: false, fallbacks: providers,
	semanticSummary: alternate ? { provider: alternate, model: id, allowContext: true, fallback: "stop" } : undefined,
	preferredModels: { "openai-codex": [id] }, pinnedModels: { "openai-codex": id } });
after(() => rmSync(dir, { recursive: true, force: true }));

// A low usage receipt after a successful answer does not make a large
// next request small. These cover the post-transition, same-route path.
test("managed Codex: protect a later reply without changing usage, continuation or other clients", projection, async () => {
	const manager = SessionManager.inMemory(dir), controller = new AbortController();
	const route = { ...model, contextWindow: 272000, maxTokens: 128000 };
	const ctx = { model: route, sessionManager: manager, signal: controller.signal };
	const text = "x".repeat(620000), prompt = { role: "user" as const, content: text, timestamp: 1 };
	manager.appendMessage(prompt);
	const handoff = createDestinationHandoff({} as any, () => true, () => 1);
	const client = { sessionId: manager.getSessionId(), signal: controller.signal };
	handoff.begin(ctx, route);
	handoff.settle({ role: "assistant", stopReason: "stop", provider, model: id });
	const messages = [prompt, { role: "assistant", provider, model: id, api, content: [], usage, timestamp: 2, stopReason: "stop" }];
	assert.equal(handoff.requiresCut(ctx, route), false);
	assert.equal(handoff.project(messages, ctx), undefined);
	assert.equal(handoff.pending(), false, "not a model transition");
	assert.equal(handoff.bind(route, { sessionId: "other" }), undefined);
	let transport: any;
	const stream = createPayloadStream(body => body, () => ({ streamSimple: (_m, _c, options) => options }));
	const pi = recoveryProviderAPI({ registerProvider: (_id: string, cfg: any) => { transport = cfg.streamSimple; } } as any, handoff.bind, new Map());
	pi.registerProvider(provider, { api, streamSimple: stream } as any);
	const send = (extra = {}) => transport(route, { messages }, { ...client, ...extra });
	const options = send();
	assert.ok(options.maxTokens >= 32768 && options.maxTokens < route.maxTokens);
	assert.equal(options.disableContinuation, undefined);
	assert.equal(send({ maxTokens: 16000 }).maxTokens, 16000);
	assert.equal(send({ sessionId: "unrelated" }).maxTokens, undefined);
	assert.ok("usage" in messages[1] && messages[1].usage === usage);
	await options.onPayload({ input: text, max_output_tokens: options.maxTokens }, route);
	await assert.rejects(options.onPayload({ input: text, max_output_tokens: route.maxTokens }, route), /destination admission/);
	manager.appendMessage({ ...prompt, timestamp: 3, content: "z".repeat(180000) });
	await assert.rejects(options.onPayload({ input: "small" }, route), /destination changed/);
	assert.equal(handoff.requiresCut(ctx, route), true, "do not start an oversized ordinary turn");
	controller.abort();
	await assert.rejects(options.onPayload({ input: "small" }, route), { name: "AbortError" });
});

test("ordinary view is confined to the actual managed run and cannot be borrowed by a later one", projection, () => {
	const manager = SessionManager.inMemory(dir);
	const run = new AbortController();
	const ctx = { model, sessionManager: manager, signal: run.signal };
	const session = { sessionId: manager.getSessionId(), signal: run.signal };
	const messages = [{ role: "user", content: "short", timestamp: 1 }];
	let enabled = false;
	const handoff = createDestinationHandoff({} as any, () => enabled, () => 0);
	handoff.project(messages, ctx); assert.equal(handoff.bind(model, session), undefined);
	enabled = true;
	handoff.project(messages, ctx);
	assert.equal(handoff.bind(model, session), undefined, "no transition or checkpoint, leave Pi alone");
	handoff.begin(ctx, model);
	handoff.settle({ role: "assistant", stopReason: "stop", provider, model: id });
	handoff.project(messages, ctx);
	const first = handoff.bind(model, session)!;
	assert.equal(typeof first, "function");
	first({ input: "short" }, model);
	handoff.project(messages, ctx);
	assert.throws(() => first({ input: "short" }, model), /destination changed/);
	run.abort();
	assert.equal(handoff.bind(model, { ...session, signal: new AbortController().signal }), undefined);
	handoff.reset();
	const fresh = { ...ctx, signal: new AbortController().signal };
	handoff.project(messages, fresh);
	assert.equal(handoff.bind(model, { ...session, signal: fresh.signal }), undefined);
	const anchor = manager.appendCustomEntry("old-anchor", {});
	manager.appendCompaction("retained rule", anchor, 91000);
	handoff.restore(fresh);
	assert.equal(handoff.active(fresh), false, "legacy checkpoint is not itself a handoff");
	handoff.project(messages, fresh);
	assert.equal(typeof handoff.bind(model, { ...session, signal: fresh.signal }), "function");
	const foreign = { ...fresh, sessionManager: SessionManager.inMemory(dir) };
	handoff.project(messages, foreign);
	assert.equal(handoff.bind(model, { sessionId: foreign.sessionManager.getSessionId(), signal: fresh.signal }), undefined);
});

for (const mode of ["plain", "goal", "small", "warm", "filtered", "steer", "followUp", "escape", "abort", "veto", "disabled", "repair", "reopen", "fits-open"] as const) {
	test(`resumed same route: ${mode}`, { timeout: 15000, skip: process.env.PI_REQUIRE_REQUEST_BUDGET !== "1" ||
		(mode === "goal" && !goalEntry) || ((mode === "repair" || mode === "reopen") && (!!alternate || !goalEntry)) ||
		(mode === "fits-open" && !!alternate) }, async () => {
		const repair = mode === "repair" || mode === "reopen";
		const withGoal = mode === "goal" || repair;
		const small = mode === "small" || mode === "fits-open";
		const route = repair || mode === "fits-open" ? { ...model, baseUrl: "https://chatgpt.com/backend-api" } : model;
		const warm = mode === "warm" || mode === "filtered";
		const seed = SessionManager.create(dir, join(dir, "sessions"));
		seed.appendMessage({ role: "user", content: "Earlier rule", timestamp: 1 });
		const anchor = seed.appendCustomEntry("test-anchor", {});
		const archives = createRecoveryArchives(() => seed);
		seed.appendCompaction("PRESERVE_RULE", anchor, 90000, { [RECOVERY_DETAIL]: archives.capture().descriptor }, true);
		archives.close();
		for (let i = 0; i < (small ? 1 : warm ? 9 : 16); i++) {
			seed.appendMessage({ role: "user", content: "OLD_" + i + ": " + "a".repeat(12000), timestamp: Date.now() });
			seed.appendMessage({ role: "assistant", api, provider, model: id, timestamp: Date.now(), usage, stopReason: "stop",
				content: [{ type: "thinking", thinking: "NOT_PUBLIC", thinkingSignature: "q".repeat(12000) }, { type: "text", text: "DONE" }] });
		}
		if (mode === "filtered") seed.appendCustomMessageEntry("fixture-rpc", "LOCAL_ONLY", false);
		const { delayRoute } = await import("../recovery-guard.ts");
		const { flightType, openAttempt } = await import("../summary-role.ts");
		const { semanticKey } = await import("../recovery-semantic.ts");
		if (mode === "fits-open") seed.appendCustomEntry(flightType, { route: delayRoute(route) });
		let manager = SessionManager.open(seed.getSessionFile()!);
		const open = () => openAttempt(manager.getBranch(), semanticKey);
		const start = manager.getBranch().length;
		const settings = SettingsManager.inMemory({ packages: [], compaction: { enabled: mode !== "disabled", reserveTokens: 32000, keepRecentTokens: 12000 },
			retry: { enabled: false }, ...({ cacheWarming: "off" } as Record<string, unknown>) });
		const errors: unknown[] = [], summaries: string[] = [], foreground: string[] = [], effects: string[] = [];
		const events: string[] = [];
		const original = getApiProvider(api), realFetch = globalThis.fetch;
		globalThis.fetch = async () => { throw Error("external request forbidden"); };
		let session: any, late: Promise<void> | undefined, admissions = 0;
		const goals = () => manager.getEntries().flatMap((e: any) => e.customType === "goal-state" && e.data.goal ? [e.data.goal] : []);
		const goal = () => goals().at(-1);
		function stream(m: any, context: any, options: any) {
			const s = createAssistantMessageEventStream();
			queueMicrotask(async () => {
				const msg: any = { role: "assistant", api, provider: m.provider, model: id, timestamp: Date.now(), usage, stopReason: "stop", content: [] };
				try {
					const shape = warm ? { input: context.messages.map(({ role, content }: any) => ({ role, content })) } : { messages: context.messages };
					const payload = { model: m.id, ...shape, tools: context.tools, max_output_tokens: options.maxTokens ?? m.maxTokens };
					const final = await options.onPayload?.(payload, m) ?? payload;
					if (warm && foreground.length === 2) assert.ok(!fitsDestination(final, m), "without a measurement the last payload would be refused");
					else assert.ok(fitsDestination(final, m), JSON.stringify({ provider: m.provider, api: m.api, window: m.contextWindow, max: m.maxTokens,
						cap: final.max_output_tokens, bytes: JSON.stringify(final).length, summaries: summaries.length, foreground: foreground.length, events }));
					const body = JSON.stringify(final);
					if (body.includes("You are a context summarization assistant")) {
						assert.equal(m.provider, alternate ?? provider);
						if (!alternate && mode !== "escape" && mode !== "abort") {
							await summaryTransport(m, options, final, "fixture-" + provider, "fixture-" + provider, "NEW_SUMMARY PRESERVE_RULE");
						}
						if (alternate) {
							const off = globalThis.fetch, url = model.baseUrl + "/codex/responses";
							try {
								globalThis.fetch = async (target, init) => {
									assert.equal(target, url); assert.equal(init?.redirect, "error");
									return new Response(null, { status: 200 });
								};
								const { status } = await options.fetch(url, { method: "POST", body, headers: {
									authorization: "Bearer fixture-" + alternate, "chatgpt-account-id": "fixture-" + alternate } });
								await options.onResponse({ status, headers: {} }, m);
							} finally { globalThis.fetch = off; }
						}
						summaries.push(body);
						if (mode === "escape" || (repair && summaries.length === 1)) session.abortCompaction();
						if (mode === "abort") void session.abort();
						msg.content = [{ type: "text", text: "NEW_SUMMARY PRESERVE_RULE" }];
						if (alternate) {
							const item = { type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: msg.content[0].text }] };
							await options.onProviderStreamEvent({ type: "response.output_item.done", item }, m);
							await options.onProviderStreamEvent({ type: "response.completed", response: { status: "completed", id: "test", output: [item] } }, m);
						}
					} else {
						assert.equal(m.provider, provider);
						foreground.push(body);
						const active = goal();
						if (warm && foreground.length < 3) {
							msg.stopReason = "toolUse";
							msg.usage = { ...usage, input: 15000, cacheRead: 27000, totalTokens: 42001 };
							msg.content = [{ type: "toolCall", id: `page-${foreground.length}`, name: "page", arguments: {} }];
						} else if (withGoal && active?.status === "active" && foreground.length === 1) {
							msg.stopReason = "toolUse";
							msg.content = [{ type: "toolCall", id: "test-only", name: "goal_complete", arguments: { goal_id: active.id, summary: "Synthetic success" } }];
						} else msg.content = [{ type: "text", text: "OK" }];
					}
				} catch (e) { errors.push(String(e)); msg.stopReason = "error"; msg.errorMessage = String(e); }
				s.push(msg.stopReason === "error" ? { type: "error", reason: "error", error: msg } : { type: "done", reason: msg.stopReason, message: msg });
				s.end(msg);
			});
			return s;
		}
		try {
			registerApiProvider({ api, stream, streamSimple: stream } as any);
			const startSession = async () => {
				const beforeOpen = summaries.length + foreground.length;
				const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: settings, noExtensions: true,
					noSkills: true, noPromptTemplates: true, noContextFiles: true, additionalExtensionPaths: withGoal ? [resolve(goalEntry!)] : [],
					extensionFactories: [(pi: any) => {
						if (mode === "filtered") pi.on("context", (event: any) => ({
							messages: event.messages.filter((m: any) => m.customType !== "fixture-rpc"),
						}));
						if (warm) pi.registerTool({ name: "page", label: "Page", description: "Read synthetic fixture",
							parameters: { type: "object", properties: {} }, execute: async (call: string) => ({
								content: [{ type: "text", text: call === "page-1" ? "FIRST_PAGE" : "LAST_PAGE" + "b".repeat(104000) }], details: {} }) });
						pi.on("session_start", (_: any, ctx: any) => {
							for (const p of providers) ctx.modelRegistry.registerProvider(p,
								{ ...ctx.modelRegistry.getRegisteredProviderConfig(p), apiKey: "offline-fixture", models: [{ ...route, provider: p }] });
						});
						pi.on("session_before_compact", (e: any) => {
							if (e.requestAdmission) admissions++;
							if (mode === "veto") return { cancel: true };
						});
						pi.on("input", async (e: any) => { if (e.text === "LATE_DIRECTION") await new Promise(r => setTimeout(r, 20)); });
					}, async pi => { await multiAccount(pi); }] });
				await loader.reload();
				const made = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager: settings, sessionManager: manager,
					resourceLoader: loader, model: route, thinkingLevel: "off" });
				session = made.session;
				assert.deepEqual(made.extensionsResult.errors, []);
				await session.bindExtensions({ mode: "print", onError: (e: unknown) => errors.push(e) });
				assert.equal(summaries.length + foreground.length, beforeOpen, "opening a journal cannot trigger generation");
				session.subscribe((e: any) => {
					if (e.type === "message_end" && e.message.role === "assistant") events.push(e.message.stopReason);
					if (e.type === "tool_execution_end") effects.push(e.toolName);
					if (e.type === "compaction_end" && e.result && (mode === "steer" || mode === "followUp"))
						late = session.prompt("LATE_DIRECTION", { streamingBehavior: mode });
				});
			};
			await startSession();
			await session.prompt((withGoal ? "/goal " : "") + "CURRENT_TASK");
			if (repair) {
				const settle = async (status: string) => {
					const until = Date.now() + 3000;
					while (goal()?.status !== status && Date.now() < until) await new Promise(r => setTimeout(r, 10));
					await session.waitForIdle();
					assert.deepEqual(errors, []);
					assert.equal(goal()?.status, status);
				};
				await settle("paused");
				const flight = open();
				assert.ok(flight);
				if (mode === "reopen") {
					await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
					session.dispose(); session = undefined;
					manager = SessionManager.open(seed.getSessionFile()!);
					await startSession();
				}
				await session.prompt("/goal resume");
				await settle("paused");
				assert.deepEqual(events, ["aborted", "aborted"]);
				const end = session.messages.findLast((m: any) => m.role === "assistant");
				assert.equal(end.usage.totalTokens, 0);
				assert.match(end.errorMessage, /summary.*check.*\/compact .*before resuming/i);
				await assert.rejects(session.compact());
				assert.equal(open(), flight);
				assert.equal(summaries.length, 1);
				assert.deepEqual([...foreground, ...effects], []);
				await session.compact("Keep rules, last instructions, receipts and next steps. Do not repeat finished work.");
				assert.equal(open(), undefined);
				assert.equal(manager.getBranch().slice(start).filter(e => e.type === "compaction").length, 1);
				const steps = summaries.length;
				assert.ok(steps > 1 && summaries.slice(1).some(body => body.includes("Keep rules")));
				await session.prompt("/goal resume");
				await settle("complete");
				assert.equal(summaries.length, steps);
				assert.ok(foreground[0].includes("NEW_SUMMARY"));
				assert.deepEqual(effects, ["goal_complete"]);
				return;
			}
			if (mode === "goal") {
				const until = Date.now() + 5000;
				while (goal()?.status !== "complete" && !errors.length && Date.now() < until) await new Promise(r => setTimeout(r, 10));
			}
			await late;
			await session.waitForIdle();
			const entries = manager.getBranch().slice(start);
			const users = entries.filter((e: any) => e.message?.role === "user");
			const saved = entries.filter(e => e.type === "compaction");
			assert.deepEqual(errors, []);
			assert.equal(session.model.provider, provider);
			if (warm) {
				assert.equal(admissions, 0);
				assert.equal(saved.length, 0);
				assert.equal(summaries.length, 0);
				assert.deepEqual(events, ["toolUse", "toolUse", "stop"]);
				assert.deepEqual(effects, ["page", "page"]);
				assert.equal(foreground.length, 3);
				assert.ok(foreground.every(body => !body.includes("LOCAL_ONLY")));
				for (const marker of ["PRESERVE_RULE", "CURRENT_TASK", "FIRST_PAGE", "LAST_PAGE"]) assert.equal(foreground[2].split(marker).length, 2);
				return;
			}
			assert.equal(admissions, small || mode === "disabled" ? 0 : 1);
			if (mode === "fits-open") { assert.ok(open()); assert.equal(summaries.length, 0); }
			assert.equal(users.filter((e: any) => JSON.stringify(e.message.content).includes("CURRENT_TASK")).length, 1);
			if (["escape", "abort", "veto", "disabled"].includes(mode)) {
				assert.equal(saved.length, 0);
				assert.equal(foreground.length, 0);
				assert.equal(effects.length, 0);
				if (mode === "disabled") assert.equal(summaries.length, 0);
				if (mode === "escape" || mode === "abort") assert.deepEqual(events, ["aborted"], "user cancellation is not a provider error");
				return;
			}
			assert.equal(saved.length, small ? 0 : 1);
			assert.equal(events.includes("error"), false);
			assert.ok(!entries.some((e: any) => e.message?.stopReason === "error"));
			if (saved.length) {
				assert.ok(summaries.some(s => s.includes("PRESERVE_RULE")));
				assert.ok(summaries.every(s => !s.includes("CURRENT_TASK") && !s.includes("NOT_PUBLIC")));
				assert.ok(foreground[0].includes("NEW_SUMMARY"));
			}
			assert.ok(foreground[0].includes("CURRENT_TASK"));
			if (mode === "goal") {
				assert.equal(goal()?.status, "complete", JSON.stringify({ events, effects, phases: goals().map(g => g.status), entries: entries.map((e: any) => e.customType ?? e.type), count: foreground.length }));
				assert.deepEqual(effects, ["goal_complete"]);
				assert.equal(users.length, 1);
			} else {
				assert.equal(foreground.length, mode === "followUp" ? 2 : 1);
				assert.equal(foreground[0].split("CURRENT_TASK").length, 2);
				assert.equal(foreground[0].includes("LATE_DIRECTION"), mode === "steer");
				assert.equal(users.length, late ? 2 : 1);
				if (late) assert.equal(foreground.at(-1)!.split("LATE_DIRECTION").length, 2);
			}
		} finally {
			if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
			if (original) registerApiProvider(original);
			globalThis.fetch = realFetch;
		}
	});
}
