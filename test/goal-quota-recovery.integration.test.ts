import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

// Optional companion integration. No personal paths, credentials or network.
// PI_GOAL_TEST_ENTRY=/absolute/path/to/pi-goal/dist/index.ts node --test test/goal-quota-recovery.integration.test.ts
// Goal 0.54.4: PI_GOAL_EXHAUST_ALL=1, then also PI_GOAL_RECOVER_ALL=1.
// Goal 0.58.3: PI_GOAL_EXHAUST_ALL=stop (default policy) or scoped (Goal owns the retry).
// Add PI_GOAL_MIXED=1 to exhaust unmanaged routes after a managed account.
// PI_GOAL_INTERRUPTION=gateway|auth: fail after the tool result instead of before it.
const interruption = process.env.PI_GOAL_INTERRUPTION;
const gateway = interruption === "gateway";
const entry = process.env.PI_GOAL_TEST_ENTRY;
const exhaustion = process.env.PI_GOAL_EXHAUST_ALL;
const goalOwnsLimit = exhaustion === "stop" || exhaustion === "scoped";
const exhaustAll = goalOwnsLimit || exhaustion === "1";
const recoverAll = process.env.PI_GOAL_RECOVER_ALL === "1";
const mixed = process.env.PI_GOAL_MIXED === "1";

const quotaCase = goalOwnsLimit ? exhaustion : !exhaustAll ? "two exhausted fallbacks" : recoverAll ? "wait then recover" : "wait then pause";
test(interruption ? `Goal after a tool result: ${interruption}` : `Goal and quota recovery: ${quotaCase}${mixed ? " (mixed)" : ""}`,
	{ skip: !entry && "set PI_GOAL_TEST_ENTRY to run the optional companion integration", timeout: 15000 }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "pmacct-goal-quota-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_OFFLINE = "1";
	const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
	const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
	const { default: multiAccount } = await import("../index.ts");
	// A refused unmanaged provider is intentionally excluded for the rest of the task.
	// Qwen-shaped test providers are managed, with no live usage or auth transport.
	const providers = interruption ? ["qwen-a", "qwen-b"] : !exhaustAll ? ["quota-a", "quota-b", "quota-c"] :
		mixed ? ["qwen-a", "quota-b", "quota-c"] : ["qwen-a", "qwen-b", "qwen-c"];
	writeFileSync(join(dir, "work.json"), JSON.stringify({ pending: 7, done: 3 }));
	let reads = 0;
	let answer: number | undefined;
	const requests: string[] = [];
	const activeRequests: string[] = [];
	let quotaRestored = false;
	let session: any;
	const goal = () => session?.sessionManager.getEntries().filter((x: any) => x.customType === "goal-state").at(-1)?.data.goal;
	const completed = () => session?.sessionManager.getEntries().some((x: any) => x.customType === "goal-state" && x.data.goal?.status === "complete");
	const waitFor = async (predicate: () => boolean) => {
		const deadline = Date.now() + 8000;
		while (!predicate()) {
			assert.ok(Date.now() < deadline, `quota recovery timed out: requests=${requests.join(",")}, goal=${goal()?.status}, errors=${JSON.stringify(errors)}`);
			await new Promise(resolve => setTimeout(resolve, 10));
		}
	};
	const models = providers.map(provider => ({ provider, id: "fixture-model", name: provider,
		api: "openai-completions" as const, baseUrl: "http://127.0.0.1:1", reasoning: false,
		input: ["text" as const], contextWindow: 100000, maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }));
	writeFileSync(join(dir, "auth.json"), JSON.stringify(Object.fromEntries(providers.map(provider => [provider, { type: "api_key", key: `fixture-${provider}` }]))));
	writeFileSync(join(dir, "provider-failover.json"), JSON.stringify({
		includeCursor: false, childProxy: false, autoDiscoverModels: false, showUsage: false,
		includeOtherProviders: true, fallbacks: providers, autoContinue: true, contextGuard: false,
		...(exhaustAll ? { cooldownMs: 1000, pendingPollMs: 100 } : {}),
		...(interruption ? { transientCooldownMs: 100, pendingPollMs: 50 } : {}), resumeAfterAllAccountsRecover: true,
	}));
	if (exhaustion === "scoped") writeFileSync(join(dir, "pi-goal.json"), JSON.stringify({ retryUsageLimits: true }));
	const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: gateway, baseDelayMs: 25 } });
	const errors: unknown[] = [];
	try {
		const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: settings,
			noExtensions: true, noSkills: true, noPromptTemplates: true,
			additionalExtensionPaths: [resolve(entry!)], extensionFactories: [pi => {
				for (const model of models) pi.registerProvider(model.provider, {
					api: model.api, baseUrl: model.baseUrl, apiKey: `fixture-${model.provider}`, models: [model],
					streamSimple: (selected: any, context: any, options: any) => {
						requests.push(selected.provider);
						// Goal may make a separate, non-task request for its completion summary.
						if (goal()?.status === "active") activeRequests.push(selected.provider);
						const stream = createAssistantMessageEventStream();
						queueMicrotask(async () => {
							const reject = interruption ? requests.length === 2 : exhaustAll ? !quotaRestored : selected.provider !== "quota-c";
							if (interruption) await options.onResponse({ status: reject ? gateway ? 504 : 401 : 200, headers: {} }, selected);
							const active = goal();
							const working = !reject && active?.status === "active";
							const result = context.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === "read-work");
							if (working && result && !result.isError) {
								const { pending, done } = JSON.parse(result.content[0].text);
								answer = pending + done;
							}
							const call = result
								? { type: "toolCall", id: "fixture-complete", name: "goal_complete", arguments: { goal_id: active?.id, summary: `Total: ${answer}` } }
								: { type: "toolCall", id: "read-work", name: "read", arguments: { path: "work.json" } };
							const message: any = { role: "assistant", api: selected.api, provider: selected.provider, model: selected.id,
								content: reject ? [] : working ? [call] : [{ type: "text", text: "OK" }],
								stopReason: reject ? "error" : working ? "toolUse" : "stop", timestamp: Date.now(),
								...(reject ? { errorMessage: gateway
									? '<html><svg><path d="M0.4015 1429.4"/></svg>Gateway time-out. Error reference number: 504</html>'
									: interruption ? "Provided authentication token is expired. Please try signing in again."
									: "You exceeded your current quota" } : {}),
								usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
							if (reject) stream.push({ type: "error", reason: "error", error: message });
							else stream.push({ type: "done", reason: message.stopReason, message });
							stream.end();
						});
						return stream;
					},
				});
			}, multiAccount],
		});
		await loader.reload();
		const result = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: loader,
			settingsManager: settings, sessionManager: SessionManager.inMemory(dir), model: models[0] });
		assert.deepEqual(result.extensionsResult.errors, []);
		session = result.session;
		await session.bindExtensions({ mode: "print", onError: (error: unknown) => errors.push(error) });
		session.subscribe((event: any) => {
			if (event.type === "tool_execution_end" && event.toolName === "read" && !event.isError) reads++;
		});
		await session.prompt("/goal Read work.json and report pending plus done after recovery");
		await waitFor(() => requests.length >= 3);
		if (interruption) {
			await waitFor(completed);
			assert.deepEqual(activeRequests, [providers[0], providers[0], providers[gateway ? 0 : 1]]);
			assert.equal(reads, 1);
			assert.equal(answer, 10);
			assert.deepEqual(errors, []);
			return;
		}
		assert.deepEqual(requests.slice(0, 3), providers);
		if (goalOwnsLimit) {
			const scoped = exhaustion === "scoped";
			await waitFor(() => scoped ? !!goal()?.waiting?.usageLimit : goal()?.status === "usage_limited");
			const owner = session.model.provider;
			quotaRestored = true;
			// Cross the extension's cooldown, not Goal's independently owned reset deadline.
			await new Promise(resolve => setTimeout(resolve, 1600));
			assert.equal(session.model.provider, owner, "switching models would cancel Goal's scoped wait");
			assert.equal(goal()?.status, scoped ? "active" : "usage_limited");
			if (scoped) assert.equal(goal()?.waiting?.usageLimit.provider, owner);
			assert.deepEqual(requests, providers);
			assert.deepEqual(errors, []);
			return;
		}
		if (exhaustAll) {
			await waitFor(() => goal()?.waiting);
			assert.equal(goal().status, "active");
			assert.equal(requests.length, 3, "no busy retry while every account is exhausted");
			if (recoverAll) {
				quotaRestored = true;
				await waitFor(completed);
				assert.equal(requests.length, 5, "one read and one completion after recovery");
				if (mixed) assert.deepEqual(requests.slice(3), ["qwen-a", "qwen-a"]);
			} else {
				await session.prompt("/goal pause");
				assert.equal(goal().status, "paused");
				// Cross the actual wake deadline. Checking only the first 150 ms missed a late retry.
				await new Promise(resolve => setTimeout(resolve, 1600));
				assert.equal(requests.length, 3, "owner pause cancels continuation");
			}
		} else {
			await waitFor(completed);
			assert.ok(requests.slice(3).every(provider => provider === "quota-c"));
			assert.equal(session.model?.provider, "quota-c");
		}
		if (!exhaustAll || recoverAll) {
			assert.equal(reads, 1);
			assert.equal(answer, 10);
		}
		assert.deepEqual(errors, []);
	} finally {
		if (session) { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
		rmSync(dir, { recursive: true, force: true });
	}
});
