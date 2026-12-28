// Real AgentSession, new process per case. Only the upstream stream is scripted.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
// Exercise native exhaustion in the normal suite. Other scenarios run in fresh
// processes with PI_RETRY_BOUNDARY, e.g. cancel, tree, follow, or exhausted.
const mode = process.env.PI_RETRY_BOUNDARY ?? "plain";
test(`After a tool: Pi and extension retry ownership (${mode})`, { timeout: 18000 }, async (t) => {
	const goalMode = mode === "goal" || mode === "pause";
	const cancelledAfter = [
		"pause",
		"stop",
		"route",
		"edited",
		"shutdown",
		"fork",
		"tree",
		"tree-stay",
		"new-tail",
	].includes(mode);
	const queued = mode === "steer" || mode === "follow";
	let submitted: Promise<void> | undefined;
	const d = mkdtempSync(join(tmpdir(), "retry-host-"));
	t.after(() => rmSync(d, { recursive: true, force: true }));
	process.env.PI_CODING_AGENT_DIR = d;
	process.env.PI_OFFLINE = "1";
	const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import(
		"@earendil-works/pi-coding-agent"
	);
	if (!("buildSessionProjection" in SessionManager.prototype))
		return t.skip("Legacy Pi has no session projection or retry omission record");
	const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
	const { default: ma } = await import("../index.ts");
	const names = ["qwen-a", "qwen-b"];
	const put = (name: string, x: any) => writeFileSync(join(d, name + ".json"), JSON.stringify(x));
	put("auth", Object.fromEntries(names.map((p) => [p, { type: "api_key", key: "fake-" + p }])));
	put("provider-failover", {
		includeCursor: false,
		childProxy: false,
		autoDiscoverModels: false,
		showUsage: false,
		debugLog: true,
		includeOtherProviders: true,
		fallbacks: names,
		autoContinue: true,
		contextGuard: false,
		transientCooldownMs: 250,
		pendingPollMs: 40,
	});
	put("pi-goal", { completionSummary: { enabled: false } });
	put("work", { receipt: "R-271" });
	const settings = SettingsManager.inMemory({
		compaction: { enabled: true },
		retry: { enabled: mode !== "off", baseDelayMs: 25, maxRetries: 3 },
	});
	const errors: any[] = [],
		req: any[] = [],
		events: string[] = [],
		notices: string[] = [];
	const sm = SessionManager.inMemory(d);
	let session: any,
		reads = 0;
	const active = () =>
		sm
			.getBranch()
			.filter((x: any) => x.customType === "goal-state" && x.data?.goal)
			.map((x: any) => x.data?.goal)
			.at(-1);
	const models = names.map((provider) => ({
		provider,
		id: "test-model",
		name: "test",
		api: "openai-completions" as const,
		baseUrl: "http://127.0.0.1:1",
		reasoning: false,
		input: ["text" as const],
		contextWindow: 272000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}));
	const trace = () =>
		readFileSync(join(d, "provider-failover-debug.log"), "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l))
			.map((x) => x.kind)
			.filter((k) =>
				[
					"transient_failure",
					"pending_resume_set",
					"continuation_injected",
					"breaker_open",
					"continuation_injection_failed",
					"retry_batch_cancelled",
				].includes(k),
			);
	try {
		const loader = new DefaultResourceLoader({
			cwd: d,
			agentDir: d,
			settingsManager: settings,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			additionalExtensionPaths: goalMode ? [resolve(process.env.PI_GOAL_TEST_ENTRY!)] : [],
			extensionFactories: [
				(pi) => {
					for (const m of models)
						pi.registerProvider(m.provider, {
							api: m.api,
							baseUrl: m.baseUrl,
							apiKey: "fake-" + m.provider,
							models: [m],
							streamSimple: (selected: any, context: any, options: any) => {
								const n = req.length + 1;
								const receipt = context.messages.filter(
									(x: any) => x.role === "toolResult" && x.toolCallId === "receipt",
								);
								req.push({
									route: selected.provider,
									at: Date.now(),
									queued: context.messages.filter(
										(x: any) => x.role === "user" && JSON.stringify(x.content).includes("QUEUE_42"),
									).length,
									proof: receipt.length === 1 && JSON.parse(receipt[0].content[0].text).receipt === "R-271",
									leak: context.messages.some((x: any) => JSON.stringify(x.content ?? "").includes("DO_NOT_ECHO")),
								});
								const reject =
									n > 1 &&
									(mode === "exhausted" ||
										n <=
											(queued || mode === "native" || mode === "off" || mode === "cancel" || mode === "abort"
												? 2
												: 5));
								const stream = createAssistantMessageEventStream();
								queueMicrotask(async () => {
									await options.onResponse?.({ status: reject ? 502 : 200, headers: {} }, selected);
									const tool =
										n === 1
											? { type: "toolCall", id: "receipt", name: "read", arguments: { path: "work.json" } }
											: goalMode && active()?.status === "active"
												? {
														type: "toolCall",
														id: "done",
														name: "goal_complete",
														arguments: { goal_id: active().id, summary: "Verified receipt R-271" },
													}
												: undefined;
									const msg: any = {
										role: "assistant",
										provider: selected.provider,
										api: selected.api,
										model: selected.id,
										timestamp: Date.now(),
										stopReason: reject ? "error" : tool ? "toolUse" : "stop",
										content: reject ? [] : tool ? [tool] : [{ type: "text", text: "done" }],
										...(reject
											? {
													errorMessage:
														mode === "html"
															? "HTTP 502 <html>DO_NOT_ECHO</html>"
															: "502 upstream request failed: DO_NOT_ECHO",
												}
											: {}),
										usage: {
											input: 1,
											output: 1,
											cacheRead: 0,
											cacheWrite: 0,
											totalTokens: 2,
											cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
										},
									};
									if (reject) stream.push({ type: "error", reason: "error", error: msg });
									else stream.push({ type: "done", reason: msg.stopReason, message: msg });
									stream.end();
								});
								return stream;
							},
						});
				},
				ma,
			],
		});
		await loader.reload();
		const made = await createAgentSession({
			cwd: d,
			agentDir: d,
			resourceLoader: loader,
			settingsManager: settings,
			sessionManager: sm,
			model: models[0],
		});
		assert.deepEqual(made.extensionsResult.errors, []);
		session = made.session;
		await session.bindExtensions({
			mode: "print",
			onError: (e: any) => errors.push(e),
			uiContext: {
				...session.extensionRunner.uiContext,
				notify: (s: string) => notices.push(s),
				setStatus() {},
				setWidget() {},
				setWorkingMessage() {},
			},
		});
		session.subscribe((e: any) => {
			if (e.type === "tool_execution_end" && e.toolName === "read" && !e.isError) reads++;
			if (e.type === "auto_retry_start" && (mode === "cancel" || mode === "abort"))
				setTimeout(() => (mode === "abort" ? void session.abort() : session.abortRetry()), 2);
			if (e.type === "auto_retry_start" && queued && e.attempt === 1)
				setTimeout(() => {
					submitted = session.prompt("QUEUE_42 new constraint.", {
						streamingBehavior: mode === "steer" ? "steer" : "followUp",
					});
				}, 2);
			if (["auto_retry_start", "auto_retry_end", "agent_end", "agent_settled"].includes(e.type))
				events.push(e.type + (e.aborted ? "!" : ""));
		});
		await session.prompt((goalMode ? "/goal " : "") + "Read work.json once. Report the receipt.");
		const end = Date.now() + 4000;
		while (req.length < 2 && Date.now() < end) await sleep(10);
		await session.waitForIdle();
		if (mode === "pause") await session.prompt("/goal pause");
		if (mode === "supersede") await session.prompt("New user decision. Stop.");
		if (mode === "stop") await session.prompt("/multi-account stop");
		if (mode === "route") await session.setModel(models[1]);
		if (mode === "edited")
			(sm as any).appendContextEdit(
				sm
					.getBranch()
					.filter((e) => e.type === "message")
					.at(-1)!.id,
				null,
			);
		if (mode === "new-tail") sm.appendCustomMessageEntry("queued-non-recovery", "Another owner", true);
		if (mode === "fork") sm.newSession();
		if (mode === "tree" || mode === "tree-stay") {
			const before = sm.getLeafId()!;
			const other = sm.getBranch().find((e) => e.type === "message" && e.message.role === "toolResult")!.id;
			assert.notEqual(other, before);
			for (const leaf of mode === "tree" ? [other, before] : [other]) {
				assert.equal((await session.navigateTree(leaf, { summarize: false })).cancelled, false);
				assert.equal(sm.getLeafId(), leaf);
			}
		}
		if (mode === "shutdown") {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			session = undefined;
		}
		await sleep(mode === "exhausted" ? 5150 : 1550);
		await submitted;
		await session?.waitForIdle();
		const logged = trace(),
			pending = logged.filter((k) => k === "pending_resume_set").length,
			wakes = logged.filter((k) => k === "continuation_injected").length;
		const noticesRetry = notices.filter((s) => s.includes("Retrying the SAME")).length;
		const branch = sm.getBranch();
		const users = branch.filter((e: any) => e.message?.role === "user").length;
		console.log(
			JSON.stringify({
				mode,
				requests: req.length,
				wakes,
				users,
				reads,
				noticesRetry,
				pending,
				events,
				errors: errors.length,
				trace: logged,
				goal: active()?.status,
				delays: req.slice(1).map((r, i) => r.at - req[i].at),
			}),
		);
		assert.deepEqual(errors, []);
		assert.equal(reads, 1);
		assert(req.every((r) => r.route === names[0]));
		if (queued) {
			assert(submitted);
			assert.equal(req.at(-1).queued, 1);
			assert.equal(req.filter((r) => r.queued).length, 1);
			assert.equal(req.at(-1).proof, true);
		}
		const expected =
			mode === "cancel" || mode === "abort"
				? 2
				: cancelledAfter
					? 5
					: mode === "follow"
						? 4
						: mode === "steer" || mode === "native" || mode === "off"
							? 3
							: mode === "exhausted"
								? 17
								: 6;
		assert.equal(
			req.length,
			expected,
			"honor exactly the allowed retry batches, including a delayed retry after native exhaustion",
		);
		assert.equal(
			wakes,
			mode === "exhausted"
				? 3
				: queued || cancelledAfter || ["native", "supersede", "cancel", "abort"].includes(mode)
					? 0
					: 1,
		);
		assert.equal(
			pending,
			queued || ["native", "abort", "cancel"].includes(mode) ? 0 : mode === "exhausted" ? 3 : 1,
			"do not announce or arm a wake before Pi finishes",
		);
		assert.equal(noticesRetry, pending);
		assert.equal(
			users,
			queued || mode === "supersede" ? 2 : mode === "fork" ? 0 : 1,
			"never represent a provider timer as owner input",
		);
		if (wakes) {
			assert(req.slice(1).every((r) => r.proof));
			assert.equal(req.at(-1).leak, false, "do not inject provider prose into context");
			assert(req[mode === "off" ? 2 : 5].at - req[mode === "off" ? 1 : 4].at >= 245);
		}
		if (goalMode) assert.equal(active()?.status, mode === "pause" ? "paused" : "complete");
		if (mode === "goal")
			assert.equal(
				branch.filter(
					(e: any) =>
						e.message?.role === "toolResult" && e.message.toolName === "goal_complete" && !e.message.isError,
				).length,
				1,
			);
		if (mode === "exhausted") assert(logged.includes("breaker_open"));
	} finally {
		if (session) {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	}
});
