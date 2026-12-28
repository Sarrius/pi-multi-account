import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { summaryTransport } from "./fixtures/summary-transport.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-native-summary-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_OFFLINE = "1";
process.env.PI_NO_LOCAL_LLM = "1";
const { compact, createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
const { getApiProvider, registerApiProvider } = await import("@earendil-works/pi-ai/compat");
const { default: multiAccount } = await import("../index.ts");
const { prepareLocalRecovery } = await import("../recovery-local.ts"); // historical fixture only
const { createRecoveryArchives } = await import("../recovery-archive.ts");
const { fitsDestination } = await import("../recovery-window.ts");
const supported = typeof (SessionManager.inMemory(dir) as any).buildSessionProjection === "function";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const usage = { input: 25, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 26, cost };
const api = "openai-codex-responses" as const;
const put = (name: string, data: any) => writeFileSync(join(dir, name), JSON.stringify(data));
after(() => rmSync(dir, { recursive: true, force: true }));

for (const mode of ["image_manual", "image_threshold", "image_overflow", "image_wide", "late_summary", "late_refusal", "budget_gate", "replay_manual", "replay_threshold", "replay_overflow", "replay_join", "replay_deadline", "ordinary", "native_host", "large_alternative", "context_retry", "split_retry", "payload_retry", "quota", "no_rotation", "all_refused", "late_length", "policy", "timeout", "retry_unchanged", "old_index", "revoked_index"] as const)
	test(`Pi /compact: ${mode}`, { skip: !supported }, async () => {
		const images = mode.startsWith("image_");
		const wide = mode === "image_wide";
		const late = mode === "late_summary" || mode === "late_refusal" || mode === "budget_gate";
		const replay = images || late || mode.startsWith("replay_");
		const automatic = mode === "replay_join" || mode === "replay_deadline";
		const reason = late || wide || automatic ? "threshold" : mode.slice(mode.indexOf("_") + 1);
		const pngs = [181972, 380604].map(n => ({ type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgoA" + "A".repeat(n - 12) }));
		const large = ["large_alternative", "no_rotation", "late_length", "policy", "timeout", "retry_unchanged"].includes(mode);
		const indexed = mode === "old_index" || mode === "revoked_index";
		const refused = ["all_refused", "policy", "late_length", "timeout", "retry_unchanged", "revoked_index"].includes(mode);
		const providers = ["openai-codex-account-2", "openai-codex-account-3"];
		const models = providers.map((provider, i) => ({ provider, id: "gpt-6-sol", name: provider, api, cost,
			baseUrl: automatic ? "https://chatgpt.com/backend-api" : "http://127.0.0.1:1", reasoning: false, input: images ? ["text" as const, "image" as const] : ["text" as const],
			contextWindow: i && mode !== "late_length" ? 1000000 : images ? 272000 : 200000, maxTokens: wide ? 128000 : 32768 }));
		put("models.json", { providers: Object.fromEntries(models.map(m => [m.provider, { modelOverrides: { [m.id]: { contextWindow: m.contextWindow } } }])) });
		put("auth.json", Object.fromEntries(providers.map((p, i) => [p, { type: "oauth", access: `mock-${i}`, refresh: `unused-${i}`, accountId: `owned-${i}`, expires: 4102444800000 }])));
		put("provider-failover.json", { childProxy: false, autoDiscoverModels: false, onlyActive: false, showUsage: false,
			followLastSuccessfulModel: false, includeOtherProviders: false, includeCursor: false, fallbacks: providers,
			...(mode === "timeout" ? { compactionWatchdogMs: 45 } : {}),
			routeCompactionToHealthyAccount: !["image_wide", "late_refusal", "budget_gate", "no_rotation", "native_host", "context_retry", "split_retry", "payload_retry"].includes(mode), ...(indexed ? { contextRecovery: "local" } : {}),
			preferredModels: { "openai-codex": [models[0].id] }, pinnedModels: { "openai-codex": models[0].id } });
		rmSync(join(dir, "provider-failover-state.json"), { force: true });
		const manager = SessionManager.create(dir, join(dir, "sessions"));
		const settings = SettingsManager.inMemory({ packages: [], compaction: { enabled: true, reserveTokens: 48000, keepRecentTokens: replay ? 30000 : 512 },
			retry: { enabled: false }, ...({ cacheWarming: "off" } as Record<string, unknown>) });
		const turns = large || indexed ? 40 : replay ? 12 : 6;
		const ids: string[] = [];
		for (let i = 0; i < turns; i++) {
			ids.push(manager.appendMessage({ role: "user", content: `OWNER_RULE_${i}: ` + "evidence ".repeat(1900), timestamp: i * 2 }));
			manager.appendMessage({ role: "assistant", api, provider: providers[0], model: models[0].id, timestamp: i * 2 + 1,
				usage, stopReason: "stop", content: [{ type: "thinking", thinking: "NOT_SUMMARY_TEXT" }, { type: "text", text: `DELIVERED_${i}` }] });
		}
		if (indexed) {
			const archives = createRecoveryArchives(() => manager);
			const cut = prepareLocalRecovery({ archives, getSession: () => manager, isCurrent: () => true, destination: models[0], protectedText: "" });
			manager.appendCompaction(cut.summary, cut.firstKept ?? manager.appendCustomEntry("anchor", {}), 400000, cut.details, true);
			archives.committed(cut.descriptor.archiveId); archives.close();
			assert.ok(!cut.summary.includes("OWNER_RULE_0:"), "old checkpoint omitted early evidence");
			if (mode === "revoked_index") (manager as any).appendContextEdit(ids[0], null);
			manager.appendMessage({ role: "user", content: "NEW_AFTER_INDEX", timestamp: Date.now() });
		}
		if (replay) {
			if (images) manager.appendMessage({ role: "system", content: "s".repeat(126000), timestamp: 99 } as unknown as Parameters<typeof manager.appendMessage>[0]);
			// Pi estimates visible text. The same-model request also replays large opaque signatures.
			manager.appendMessage({ role: "user", content: "BATCH_TASK", timestamp: 100 });
			for (let i = 0; i < 8; i++) {
				const id = `batch-${i}`, totalTokens = reason === "threshold" ? (images ? 225000 : 170000) : 200;
				const last = i === 7;
				const signature = mode === "replay_join" ? 15000 : wide ? 37000 : last && images ? 4350 : last && mode === "budget_gate" ? 435000 : 95000;
				manager.appendMessage({ role: "assistant", api, provider: providers[0], model: models[0].id, timestamp: 101 + i * 2,
					usage: { ...usage, input: totalTokens - 1, totalTokens }, stopReason: "toolUse", content: [
						{ type: "thinking", thinking: "NOT_SUMMARY_TEXT", thinkingSignature: JSON.stringify({ type: "reasoning", encrypted_content: "x".repeat(signature) }) },
						{ type: "toolCall", name: "read", id, arguments: { path: `log-${i}` } },
					] });
				const rid = manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", timestamp: 102 + i * 2,
					isError: false, content: [{ type: "text", text: i ? `RESULT_${i}` + (mode === "replay_join" ? "b".repeat(27000) : "") : "EDITED_OUT" }, ...(images && last ? pngs : [])] });
				if (!i) (manager as any).appendContextEdit(rid, { content: "RESULT_0" });
			}
			if (!images && mode !== "budget_gate") manager.appendMessage({ role: "user", content: "CANCEL_PREVIOUS", timestamp: 130 });
		}
		const retrySize = mode === "context_retry" || mode === "split_retry";
		if (mode === "split_retry") {
			manager.appendMessage({ role: "user", content: "SMALL_TURN_PREFIX", timestamp: Date.now() });
			manager.appendMessage({ role: "assistant", api, provider: providers[0], model: models[0].id, timestamp: Date.now(),
				usage, stopReason: "stop", content: [{ type: "text", text: "MUST_STAY_VERBATIM: " + "latest ".repeat(550) }] });
		} else if (!images && mode !== "budget_gate") manager.appendMessage({ role: "user", content: "MUST_STAY_VERBATIM: " + "latest ".repeat(550), timestamp: Date.now() });
		const original = getApiProvider(api), realFetch = globalThis.fetch;
		globalThis.fetch = async () => { throw new Error("external requests forbidden"); };
		const requests: { provider: string; text: string }[] = [], errors: unknown[] = [];
		const foreground: string[] = [], refusals: string[] = [], reasons: string[] = [];
		const generated = (i: number) => `PI_GENERATED_${i}` + (i === 100 ? "" : images ? "x".repeat(17500) : late && i <= 2 ? "界".repeat(23000) : "");
		let guarded = 0;
		const schedule = globalThis.setTimeout;
		const deadlines: (() => void)[] = [];
		if (mode === "replay_deadline") globalThis.setTimeout = ((fn: () => void, ms: number, ...args: any[]) => {
			if (ms === 240000) deadlines.push(fn);
			return schedule(fn, ms, ...args);
		}) as typeof setTimeout;
		const response = (model: any, i: number, error?: string) => {
			const s = createAssistantMessageEventStream();
			const msg: any = { role: "assistant", api, provider: model.provider, model: model.id, timestamp: Date.now(), usage,
				content: [{ type: "text", text: generated(i) }], stopReason: error ? "error" : mode === "late_length" && i > 1 ? "length" : "stop", errorMessage: error };
			s.push(error ? { type: "error", reason: "error", error: msg } : { type: "done", reason: msg.stopReason, message: msg });
			s.end(msg); return s;
		};
		const text = (ctx: any) => ctx.messages.map((m: any) => m.content).map((c: any) => typeof c === "string" ? c : c.map((b: any) => b.text).join("")).join("\n");
		const stream = (model: any, context: any, opts: any) => {
			// Exercise the actual typed Responses output locations at the last admission hook.
			const shaped = images && !text(context).includes("You are a context summarization assistant") ? {
				input: context.messages.map((m: any) => m.role === "toolResult" ? { type: "function_call_output", call_id: m.toolCallId,
					output: m.content.map((b: any) => b.type === "image" ? { type: "input_image", detail: "auto", image_url: "data:" + b.mimeType + ";base64," + b.data } : b) } : m),
			} : { messages: context.messages };
			const payload = { ...shaped, model: model.id, max_output_tokens: opts.maxTokens ?? model.maxTokens,
				...(mode === "payload_retry" && text(context).includes("OWNER_RULE_0:") && text(context).includes("OWNER_RULE_5:") ? { extra: "x".repeat(800000) } : {}) };
			const call = Promise.resolve(opts.onPayload?.(payload, model)).then(async final => {
				if (!fitsDestination(final ?? payload, model)) errors.push("oversized dispatch");
				if (replay && !text(context).includes("You are a context summarization assistant")) {
					foreground.push(JSON.stringify(payload));
					return response(model, 100);
				}
				requests.push({ provider: model.provider, text: text(context) });
				if (mode === "timeout") return new Promise<ReturnType<typeof response>>(resolve => setTimeout(() => resolve(response(model, 1)), 170));
				const error = mode === "late_refusal" && requests.length === 3 ? "400 maximum context length exceeded" :
					mode === "retry_unchanged" ? "Unexpected transcript; HTTP 504 timeout" : retrySize && requests.length === 1 ? "400 maximum context length exceeded" : mode === "policy" ? "403 Access denied due to organization policy" :
					mode === "all_refused" || (mode === "quota" && model.provider === providers[0]) ? "429 Usage limit reached. Try again in ~147 min." : undefined;
				const slot = providers.indexOf(model.provider);
				if (await summaryTransport(model, opts, final ?? payload, `mock-${slot}`, `owned-${slot}`, generated(requests.length), error,
					mode === "late_length" && requests.length > 1)) guarded++;
				if (mode === "replay_deadline" && deadlines.length && requests.length === 2) {
					deadlines[0](); // after the POST, before the adapter settles
					await new Promise(resolve => schedule(resolve, 35));
				}
				return response(model, requests.length, error);
			});
			if (replay) void call.catch(e => refusals.push(String(e)));
			return { async result() { return (await call).result(); }, async *[Symbol.asyncIterator]() { yield* await call; } };
		};
		registerApiProvider({ api, stream, streamSimple: stream } as any);
		let session: any, preparation: any, budgetChecked = false;
		const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: settings, noExtensions: true, noSkills: true,
			noPromptTemplates: true, noContextFiles: true, extensionFactories: [(pi: any) => {
				pi.on("session_request_budget", () => { budgetChecked = true; });
				pi.on("session_before_compact", (e: any) => { reasons.push(e.reason); preparation = e.preparation; });
				pi.on("session_start", (_: any, ctx: any) => {
					for (const m of models) ctx.modelRegistry.registerProvider(m.provider, {
						...ctx.modelRegistry.getRegisteredProviderConfig(m.provider), apiKey: "synthetic-only", models: [m] });
				});
			}, async pi => { await multiAccount(pi); }] });
		try {
			await loader.reload();
			const result = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager: settings, sessionManager: manager,
				resourceLoader: loader, model: models[0], thinkingLevel: "off" });
			assert.deepEqual(result.extensionsResult.errors, []); session = result.session;
			await session.bindExtensions({ mode: "print", onError: (e: unknown) => errors.push(e) });
			if (retrySize || mode === "payload_retry") { await session.setModel(models[1]); await session.setModel(models[0]); }
			const focus = "Preserve owner constraints and corrections";
			if (replay) {
				const manual = reason === "manual";
				if (reason === "overflow") { await session.setModel(models[1]); await session.setModel(models[0]); }
				if (manual) await session.compact(focus);
				else await session.prompt("NEXT_DIRECTION");
				await session.waitForIdle();
				const saved = manager.getBranch().filter(e => e.type === "compaction");
				if (!manual && process.env.PI_REQUIRE_REQUEST_BUDGET === "1") assert.ok(budgetChecked);
				if (mode === "replay_deadline") {
					await new Promise(resolve => schedule(resolve, 75));
					assert.equal(deadlines.length, 1, "a second stream must not restart the operation budget");
					assert.equal(guarded, 2);
					assert.equal(requests.length, 2);
					assert.equal(foreground.length, 0);
					assert.equal(manager.getBranch().filter(e => e.type === "compaction").length, 0);
					assert.ok(manager.getBranch().some(e => e.type === "custom" && e.customType === "multi-account:summary-flight:v1"));
					assert.match(readFileSync(join(dir, "provider-failover-debug.log"), "utf8"), /recovery:summary_timeout/);
					return;
				}
				if (mode === "replay_join") {
					assert.equal(requests.length, 1, "one Pi synthesis for both sides of a fitting split");
					assert.equal(guarded, 1);
					assert.ok(requests[0].text.indexOf("OWNER_RULE_0:") >= 0 && requests[0].text.indexOf("OWNER_RULE_0:") < requests[0].text.indexOf("BATCH_TASK"));
					assert.match(requests[0].text, /unfinished turn/);
				}
				if (mode === "late_refusal" || mode === "budget_gate") {
					assert.deepEqual(reasons, budgetChecked ? ["threshold"] : ["threshold", "overflow"]);
					if (budgetChecked) {
						assert.deepEqual(refusals, []);
						assert.match(session.messages.at(-1)?.errorMessage ?? "", /^Request not sent:/);
					}
				}
				if (mode === "late_refusal") {
					assert.equal(saved.length, 0);
					assert.equal(foreground.length, 0);
					assert.equal(requests.length, 3, "a rejected follow-on update must not restart the original summary");
					assert.ok(requests[2].text.includes("PI_GENERATED_2"));
					return;
				}
				if (mode === "budget_gate") {
					assert.equal(saved.length, 0);
					assert.equal(foreground.length, 0);
					assert.equal(requests.length, 2, "never repeat the same oversized preparation");
					const log = readFileSync(join(dir, "provider-failover-debug.log"), "utf8");
					const blocked = log.trim().split("\n").map(line => JSON.parse(line)).filter(e => e.kind === "pi_summary_blocked");
					const codes = ["recovery:retained_context_exceeds_budget"];
					if (!budgetChecked) codes.push("recovery:automatic_retry_paused");
					assert.deepEqual(blocked.slice(-codes.length).map(e => e.code), codes);
					return;
				}
				assert.equal(saved.length, 1, JSON.stringify({ reasons, refusals, summaries: requests.length, errors }));
				assert.deepEqual(errors, []);
				const preventive = budgetChecked && reason === "overflow";
				assert.deepEqual(reasons, [preventive ? "threshold" : reason]);
				assert.equal(foreground.length, manual ? 0 : 1);
				assert.equal(refusals.length, Number(!budgetChecked && reason === "overflow"));
				if (!manual) assert.equal(foreground[0].split("NEXT_DIRECTION").length, 2);
				assert.ok(saved[0].summary.includes("PI_GENERATED_"));
				if (wide) {
					// The whole Pi suffix fits, but a default 128k response allowance would not.
					assert.equal(saved[0].firstKeptEntryId, preparation.firstKeptEntryId);
					assert.ok(saved[0].fromHook);
					const wire = JSON.parse(foreground[0]);
					assert.ok(wire.max_output_tokens >= 32768 && wire.max_output_tokens < 128000);
					assert.equal(wire.input.flatMap((m: any) => m.output ?? []).filter((b: any) => b.type === "input_image").length, 2);
					return;
				}
				if (automatic) assert.equal(saved[0].firstKeptEntryId, preparation.firstKeptEntryId);
				else assert.notEqual(saved[0].firstKeptEntryId, preparation.firstKeptEntryId);
				if (mode === "late_summary") {
					assert.equal(requests.length, 3);
					assert.ok(requests[2].text.includes("<previous-summary>\nPI_GENERATED_1") && requests[2].text.includes("PI_GENERATED_2"));
					assert.ok(requests.every(r => r.provider === providers[0]));
					assert.equal(saved[0].usage?.totalTokens, 78);
					assert.ok(saved[0].summary.includes("PI_GENERATED_3"));
				}
				const source = requests.map(r => r.text).join("\n");
				assert.ok(source.includes("BATCH_TASK") && source.includes("RESULT_0"));
				assert.doesNotMatch(source, /NOT_SUMMARY_TEXT|encrypted_content|EDITED_OUT|CANCEL_PREVIOUS|MUST_STAY_VERBATIM|NEXT_DIRECTION/);
				assert.ok((saved[0].details as any).readFiles.includes("log-0"));
				const kept = manager.buildSessionContext().messages, tail = JSON.stringify(kept);
				if (images) {
					assert.equal(requests.length, 2);
					for (const b of pngs) {
						assert.equal(tail.split(b.data + '"').length, 2);
						if (!manual) assert.equal(foreground[0].split(b.data + '"').length, 2);
					}
				}
				for (const marker of images ? ["RESULT_7"] : ["CANCEL_PREVIOUS", "MUST_STAY_VERBATIM", "RESULT_7"]) assert.equal(tail.split(marker).length, 2);
				assert.deepEqual([... (source + tail).matchAll(/RESULT_(\d+)/g)].map(m => Number(m[1])), [0,1,2,3,4,5,6,7]);
				assert.deepEqual(kept.flatMap((m: any) => m.role === "assistant" && m.stopReason === "toolUse" ? [m.content[1].id] : []),
					kept.flatMap((m: any) => m.role === "toolResult" ? [m.toolCallId] : []));
				return;
			}
			const operation = session.compact(focus);
			if (refused) await assert.rejects(operation); else await operation;
			await session.waitForIdle();
			if (mode === "timeout") await new Promise(resolve => setTimeout(resolve, 200)); // late response cannot commit
			assert.deepEqual(errors, []);
			assert.equal(session.model.provider, providers[0], "summarizer selection cannot switch the foreground route");
			const cuts = manager.getBranch().filter((e: any) => e.type === "compaction" && !e.details?.multiAccountLocalV1);
			assert.equal(cuts.length, refused ? 0 : 1);
			assert.ok(requests.every(r => !/NOT_SUMMARY_TEXT|Local working set|coherent current-work handoff/.test(r.text)));
			// Compare against a native control with the fixture's private blocks removed.
			// Pi through 1.3 applies custom focus to history but not a split prefix.
			const control: string[] = [];
			if (["ordinary", "large_alternative", "native_host", "split_retry"].includes(mode)) {
				const history = preparation.messagesToSummarize.map((m: any) => m.role === "assistant"
					? { ...m, content: m.content.filter((b: any) => b.type === "text") } : m);
				await compact({ ...preparation, messagesToSummarize: history }, models[Number(large)] as any, undefined, undefined, focus, undefined, "off",
					((m: any, c: any) => { control.push(text(c)); return response(m, 1); }) as any);
			}
			for (const request of requests) {
				if (mode === "split_retry" && request.text.includes("SMALL_TURN_PREFIX"))
					assert.equal(request.text, control.at(-1), "preserve Pi's complete native prefix prompt, including any focus");
				else assert.ok(request.text.includes(`Additional focus: ${focus}`));
			}
			const routes = requests.map(r => r.provider);
			if (mode === "revoked_index") assert.deepEqual(routes, []);
			if (["policy", "timeout", "retry_unchanged"].includes(mode)) assert.deepEqual(routes, [providers[1]]);
			if (mode === "all_refused") {
				assert.deepEqual(routes, providers);
				const state = JSON.parse(readFileSync(join(dir, "provider-failover-state.json"), "utf8"));
				for (const provider of providers) assert.ok(state.limitRefusalByProvider?.[provider]?.retryAt > Date.now(),
					"each distinct refused account needs its own backoff");
			}
			if (mode === "late_length") assert.deepEqual(routes, [providers[0], providers[0]]);
			if (refused) return;
			const cut = cuts[0] as any;
			if (mode === "ordinary" || mode === "large_alternative" || mode === "native_host") {
				assert.deepEqual(routes, [providers[Number(large)]]);
				// Even with native failure callbacks a direct POST must be fenced before dispatch.
				assert.equal(guarded, requests.length);
				assert.equal(cut.fromHook, true, "the managed route calls native compact under the pre-send guard");
				assert.ok(manager.getBranch().some((e: any) => e.customType === "multi-account:summary-flight:v1" && e.id === cut.parentId));
				assert.ok(control.length === requests.length && control.every((s, i) => s === requests[i].text), "same native summary prompt as unmodified Pi");
			}
			if (mode === "quota") assert.deepEqual(routes, providers);
			if (mode === "no_rotation" || mode === "payload_retry") {
				assert.deepEqual(routes, [providers[0], providers[0]]);
				assert.ok(requests[1].text.includes("<previous-summary>\nPI_GENERATED_1"));
				assert.equal(cut.usage.totalTokens, 52);
			}
			if (mode === "split_retry") {
				assert.equal(requests.filter(r => r.text.includes("SMALL_TURN_PREFIX")).length, 1);
				assert.ok(cut.summary.includes("Turn Context (split turn)"));
			}
			if (retrySize) {
				assert.ok(requests.length > 2 && requests.slice(1).every(r => r.text.length < requests[0].text.length && r.provider === providers[0]), "never retry a rejected size unchanged");
			}
			const accepted = mode === "quota" || retrySize ? requests.slice(1) : requests;
			assert.deepEqual(accepted.flatMap(r => Array.from(r.text.matchAll(/OWNER_RULE_([0-9]+):/g), m => Number(m[1]))),
				Array.from({ length: turns }, (_, i) => i));
			assert.ok(cut.summary.includes(`PI_GENERATED_${requests.length}`));
			assert.equal(JSON.stringify(manager.buildSessionContext().messages).split("MUST_STAY_VERBATIM").length, 2);
		} finally {
			if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
			if (original) registerApiProvider(original);
			globalThis.setTimeout = schedule;
			globalThis.fetch = realFetch;
		}
	});
