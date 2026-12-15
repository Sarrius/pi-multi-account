import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pm-handoff-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_OFFLINE = "1";
process.env.PI_NO_LOCAL_LLM = "1";
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
const { getApiProvider, registerApiProvider } = await import("@earendil-works/pi-ai/compat");
const { default: multiAccount } = await import("../index.ts");
const { createRecoveryArchives, RECOVERY_VIEW } = await import("../recovery-archive.ts");
const api = "openai-codex-responses" as const;
const supported = typeof (SessionManager.inMemory(dir) as any).buildSessionProjection === "function";
const write = (name: string, data: unknown) => writeFileSync(join(dir, name), JSON.stringify(data));
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const usage = { input: 20, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 21, cost };
const original = `BEGIN:RED-42\n${"background ".repeat(3800)}END:GREEN-7`;
const systemPrompt = "Required prefix. ".repeat(12500);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
after(() => rmSync(dir, { recursive: true, force: true }));

for (const mode of ["switch", "native", "restart", "quota", "cascade", "delayed_budget", "skip_unfit", "unfit", "short", "late_edit", "server_overflow", "expanded_payload", "threshold", "quota_threshold", "aborted_threshold", "wide_output", "queued", "queued_threshold", "queued_after_compaction", "queued_overflow", "disable", "opt_out", "cross_api"] as const)
	test(`adaptive 1M -> 272k handoff: ${mode}`, { skip: !supported }, async () => {
		const flushAfterCompaction = mode === "queued_after_compaction" || mode === "queued_overflow";
		const queued = mode === "queued" || mode === "queued_threshold" || flushAfterCompaction;
		const disabled = mode === "disable" || mode === "opt_out";
		const abort = mode === "aborted_threshold", delayed = mode === "delayed_budget";
		const automatic = queued || abort || delayed || mode === "cross_api" || mode === "quota" || mode === "cascade" || mode === "skip_unfit" || mode === "quota_threshold";
		const threshold = abort || mode === "threshold" || mode === "quota_threshold" || mode === "queued_threshold" || mode === "queued_after_compaction";
		const providers = Array.from({ length: mode === "cascade" ? 4 : delayed || mode === "skip_unfit" ? 3 : 2 }, (_, i) => `openai-codex-account-${i + 2}`);
		const models = providers.map((provider, i) => ({ provider, id: "gpt-6-sol", api, name: provider, reasoning: false,
			baseUrl: "http://127.0.0.1:1", input: ["text" as const], cost, maxTokens: mode === "wide_output" ? 128000 : 32768,
			contextWindow: !i ? 1000000 : i === 1 && (mode === "skip_unfit" || mode === "unfit") ? 64000 : 272000 }));
		if (mode === "cross_api") {
			providers[0] = "wide-test";
			Object.assign(models[0], { provider: providers[0], id: "wide-test-model", api: "openai-completions" });
		}
		const last = providers.at(-1)!;
		write("models.json", { providers: Object.fromEntries(models.map(m => [m.provider, { modelOverrides: { [m.id]: { contextWindow: m.contextWindow } } }])) });
		write("auth.json", Object.fromEntries(providers.map((p, i) => [p, p === "wide-test" ? { type: "api_key", key: "synthetic-wide-test" } : { type: "oauth", access: `synthetic-${i}`, refresh: `synthetic-refresh-${i}`, accountId: `owned-${i}`, expires: 4102444800000 }])));
		write("provider-failover.json", { childProxy: false, autoDiscoverModels: false, showUsage: false, autoContinue: true,
			onlyActive: false, followLastSuccessfulModel: false, includeOtherProviders: mode === "cross_api", fallbacks: providers, recoverLargeContext: mode !== "opt_out",
			...(delayed ? { maxAutoContinuesPerPrompt: 1 } : {}),
			preferredModels: { "openai-codex": [models[0].id] }, pinnedModels: { "openai-codex": models[0].id }, includeCursor: false });
		rmSync(join(dir, "provider-failover-state.json"), { force: true });
		if (delayed) write("provider-failover-state.json", { exhaustedUntilByProvider:
			Object.fromEntries(providers.slice(1).map(p => [p, Date.now() + 1000])) });
		const settings = SettingsManager.inMemory({ packages: [], compaction: { enabled: true, reserveTokens: 48000, keepRecentTokens: 30000 },
			retry: { enabled: false }, ...({ cacheWarming: "off" } as Record<string, unknown>) });
		let manager = SessionManager.create(dir, join(dir, "sessions"));
		manager.appendMessage({ role: "user", content: "Use the old mapping RED-42.", timestamp: 1 });
		let originalId = "";
		const count = mode === "short" || disabled ? 1 : 28;
		for (let i = 0; i < count; i++) {
			const toolCallId = `completed-${i}`;
			manager.appendMessage({ role: "assistant", provider: providers[0], api: models[0].api, model: models[0].id,
				content: [{ type: "thinking", thinking: "NOT_PUBLIC", thinkingSignature: "NOT_PUBLIC" },
					{ type: "toolCall", name: "read", id: toolCallId, arguments: { path: `owned-${i}` } }],
				usage: disabled ? usage : { ...usage, input: 430435, totalTokens: 430436 }, stopReason: "toolUse", timestamp: 2 * i + 2 });
			const id = manager.appendMessage({ role: "toolResult", toolCallId, toolName: "read", isError: threshold,
				content: [{ type: "text", text: original }], timestamp: 2 * i + 3 });
			if (!i) originalId = id;
		}
		manager.appendMessage({ role: "user", content: "Cancel RED-42. Use GREEN-7. Prior external effect unknown: verify before retry.", timestamp: 60 });
		const realFetch = globalThis.fetch, realApi = getApiProvider(api);
		globalThis.fetch = (async () => { throw new Error("external requests forbidden"); }) as typeof fetch;
		const calls: string[] = [], failures: string[] = [], errors: any[] = [], effects: string[] = [];
		let session: any, returning = false, prepared = 0, edited = false;
		function stream(model: any, context: any, options: any = {}) {
			const s = createAssistantMessageEventStream();
			queueMicrotask(async () => {
				const message: any = { role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: Date.now(), usage,
					content: [{ type: "text", text: "DONE" }], stopReason: "stop" };
				try {
					const payload = { messages: context.messages, tools: context.tools ?? [], system: context.systemPrompt,
						max_output_tokens: options.maxTokens ?? model.maxTokens };
					await options.onPayload?.(payload, model);
					const body = JSON.stringify(payload);
					if (body.includes("Prepare a coherent current-work handoff")) {
						prepared++;
						if (abort && prepared === 1) session.abortCompaction();
						message.content = [{ type: "text", text: "Revised mapping GREEN-7; verify unknown effects before retry." }];
					} else {
						calls.push(model.provider);
						const results = context.messages.filter((m: any) => m.role === "toolResult");
						if (!body.includes("Required prefix.") || !body.includes(queued && model.provider === last ? "NEW_DIRECTION" : "OWNER_NEXT")) errors.push("protected prefix or new input missing");
						if (prepared && (!body.includes("Cancel RED-42") || !body.includes("external effect unknown"))) errors.push("lost a recent correction during preparation");
						if (queued && model.provider === last && body.includes("Provider failover activated:")) errors.push("queued task must supersede continuation");
						if (mode === "wide_output" && model.provider === last && !(payload.max_output_tokens >= 32768 && payload.max_output_tokens < 128000)) errors.push("output not fitted");
						if (disabled) {
							if (options.disableContinuation || results[0]?.content[0]?.text !== original ||
								!context.messages.some((m: any) => m.role === "assistant" && m.usage.totalTokens === 21)) errors.push("disabled feature changed ordinary request");
						} else if (model.provider === providers[0]) {
							if (results.filter((m: any) => m.content[0].text === original).length !== count || body.includes("Partial historical result")) errors.push("larger model did not get originals");
						} else if (!prepared) {
							if (!body.includes("Cancel RED-42") || !body.includes("external effect unknown") || body.includes("NOT_PUBLIC")) errors.push("lost correction or replayed thinking");
							if (context.messages.some((m: any) => m.role === "assistant" && m.usage.totalTokens > 0)) errors.push("stale usage");
							if (results[0]?.content[0].text.includes("Partial historical result") !== (mode !== "short")) errors.push("wrong view");
							if (results[count - 1]?.content[0].text !== original) errors.push("lost recent result");
							if (!options.disableContinuation) errors.push("server delta not fenced");
						}
						if (queued && !flushAfterCompaction && model.provider !== last) await session.prompt("NEW_DIRECTION: stop the previous task.", { streamingBehavior: "followUp" });
						if (automatic && !returning && model.provider !== last) throw new Error("You have hit your ChatGPT usage limit (plus plan). Try again in ~147 min.");
						if (mode === "server_overflow" && !prepared) throw new Error("maximum context length exceeded");
						if (mode === "switch" && !returning && !results.some((m: any) => m.toolName === "ma_history_read")) {
							message.stopReason = "toolUse";
							message.content = [{ type: "toolCall", name: "ma_history_read", id: "verify-original", arguments: { id: originalId } }];
						}
					}
				} catch (e) {
					failures.push(String(e)); message.stopReason = "error"; message.errorMessage = String(e); message.content = [];
				}
				s.push(message.stopReason === "error" ? { type: "error", reason: "error", error: message } : { type: "done", reason: message.stopReason, message });
				s.end(message);
			});
			return s;
		}
		registerApiProvider({ api, stream, streamSimple: stream } as any);
		async function open(index: number) {
			const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: settings, noExtensions: true, noSkills: true,
				noContextFiles: true, noPromptTemplates: true, systemPrompt, extensionFactories: [async pi => { await multiAccount(pi); }, (pi: any) => {
					if (mode === "cross_api") pi.registerProvider(providers[0], { api: models[0].api, baseUrl: models[0].baseUrl, apiKey: "owned-no-network", models: [models[0]], streamSimple: stream });
					pi.on("session_start", (_e: any, ctx: any) => {
						for (const m of models) {
							if (m.provider === "wide-test") continue;
							const cfg = ctx.modelRegistry.getRegisteredProviderConfig(m.provider);
							ctx.modelRegistry.registerProvider(m.provider, { ...cfg, apiKey: "owned-no-network", models: [m] });
						}
					});
					pi.on("input", (event: any) => {
						// Print mode disposes the session as soon as the original prompt
						// settles. A fire-and-forget replacement can vanish before dispatch.
						if (event.source === "extension" && event.text.startsWith("OWNER_NEXT")) errors.push("requeued the original input");
					});
					pi.on("before_provider_request", async (event: any, ctx: any) => {
						if (!edited && mode === "late_edit") { edited = true; (manager as any).appendContextEdit(originalId, null); }
						if (!edited && (mode === "expanded_payload" || (mode === "queued_overflow" && ctx.model.provider === last))) { edited = true; return { ...event.payload, extra: "x".repeat(1000000) }; }
					});
				}] });
			await loader.reload();
			const result = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager: settings, resourceLoader: loader,
				sessionManager: manager, model: models[index], thinkingLevel: "off" });
			assert.deepEqual(result.extensionsResult.errors, []);
			session = result.session;
			await session.bindExtensions({ mode: "print", onError: (error: any) => errors.push(error) });
			session.subscribe((event: any) => {
				// InteractiveMode keeps input in a private queue during compaction.
				// It submits the user's steer on compaction_end without waiting for it.
				if (flushAfterCompaction && event.type === "compaction_end" && event.result) {
					void session.prompt("NEW_DIRECTION: stop the previous task.", { streamingBehavior: "steer" })
						.catch((error: unknown) => errors.push(error));
				}
				if (event.type === "tool_execution_end") effects.push(event.isError ? "error" : event.toolName);
			});
		}
		async function close() {
			if (!session) return;
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); session = undefined;
		}
		try {
			await open(0);
			if (mode === "switch") await session.prompt(`/multi-account switch ${last}`);
			else if (!automatic) await session.setModel(models[1]);
			if (mode === "restart") {
				await close(); manager = SessionManager.open(manager.getSessionFile()!); await open(1);
			}
			if (!automatic) assert.equal(session.model.provider, last);
			if (mode === "disable") await session.prompt("/multi-account disable");
			await session.prompt("OWNER_NEXT: follow the corrected mapping; do not repeat completed actions.");
			const deadline = Date.now() + 7000;
			while (automatic && !abort && (delayed ? calls.length < 2 : session.getLastAssistantText() !== "DONE") && Date.now() < deadline) await sleep(20);
			await session.waitForIdle();
			assert.deepEqual(errors, []);
			if (delayed) {
				assert.deepEqual(calls, providers.slice(0, 2), "idle continuation must not reset the per-prompt budget");
				assert.equal(session.model.provider, providers[1]);
				return;
			}
			assert.equal(session.model.provider, last, JSON.stringify({ calls, failures, lastError: session.messages.at(-1)?.errorMessage?.slice(0, 150) }));
			if (abort) {
				assert.deepEqual(calls, [providers[0]]);
				assert.equal(prepared, 1, "Escape is not an invitation to restart compaction");
				assert.equal(manager.getBranch().some((e: any) => e.type === "compaction" || e.customType === "multi-account:handoff"), false);
				return;
			}
			if (mode === "unfit" || mode === "late_edit") {
				assert.equal(calls.length + prepared, 0);
				assert.match(failures[0], mode === "unfit" ? /destination admission/ : /destination changed/);
				return;
			}
			assert.equal(session.getLastAssistantText(), "DONE", JSON.stringify({ calls, failures, prepared }));
			assert.deepEqual(effects, mode === "switch" ? ["ma_history_read"] : []);
			const semantic = mode === "server_overflow" || mode === "expanded_payload" || mode === "queued_overflow" || threshold;
			assert.equal(manager.getBranch().filter(e => e.type === "compaction").length, semantic ? 1 : 0, JSON.stringify({ calls, failures, prepared }));
			assert.equal(prepared > 0, semantic);
			assert.deepEqual(calls, automatic ? providers.filter((_, i) => mode !== "skip_unfit" || i !== 1) :
				mode === "switch" || mode === "server_overflow" ? [last, last] : [last]);
			assert.equal(failures.length, automatic ? calls.length - 1 + Number(mode === "queued_threshold" || mode === "queued_overflow") : semantic && !threshold ? 1 : 0);
			if (mode === "short" || semantic || disabled) return;
			const restored = SessionManager.open(manager.getSessionFile()!);
			assert.equal(restored.getBranch().filter((e: any) => e.customType === RECOVERY_VIEW).length, 1);
			assert.ok(createRecoveryArchives(() => restored).read(originalId).text.includes("BEGIN:RED-42"));
			assert.equal(restored.getBranch().filter((e: any) => e.message?.usage?.totalTokens === 430436).length, count);
			if (mode === "restart") {
				await close(); manager = restored; await open(1);
				await session.prompt("Stay on smaller model"); await session.waitForIdle();
				assert.deepEqual(calls, [last, last]);
			}
			if (!automatic) {
				returning = true;
				await session.setModel(models[0]);
				await session.prompt("Check originals"); await session.waitForIdle();
				assert.equal(calls.at(-1), providers[0]);
				assert.equal(prepared, 0);
				assert.deepEqual(errors, []);
			}
		} finally {
			await close(); if (realApi) registerApiProvider(realApi); globalThis.fetch = realFetch;
		}
	});
