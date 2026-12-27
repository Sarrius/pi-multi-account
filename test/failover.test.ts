/**
 * State-machine tests for pi-multi-account.
 *
 * The harness drives the real extension in Pi's actual event order:
 * provider responses (possibly retried) -> final assistant message -> agent_end.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { VERSION as PI_HOST_VERSION } from "@earendil-works/pi-coding-agent";
import { piAutoPersistsSelectedModel } from "../pi-contract.ts";
import { childFacingAuthEntryForSlot } from "../slot-proxy-auth.ts";
import { publishedRouteFor } from "../slot-proxy.ts";
import { XAI_SUBSCRIPTION_USAGE_URL, ZAI_CODING_CN_USAGE_URL } from "../usage.ts";

function usesModernAgentContext(version: string): boolean {
	const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map(Number);
	return major > 0 || (major === 0 && minor >= 86);
}

// The suite shares one synthetic agent directory. Do not let a previous case's
// proxy, refresh timer or compaction observer run against the next fixture.
const openSessions = new Set<() => Promise<unknown>>();
test.afterEach(async () => {
	for (const shutdown of [...openSessions].reverse()) await shutdown();
});

// Provider responses are scripted by individual tests. Unscripted metadata
// probes must never send fixture credentials outside this process's loopback.
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("Offline failover fixture");
	return nativeFetch(input, { ...init, redirect: "error" });
};
test.after(() => { globalThis.fetch = nativeFetch; });

const AGENT_DIR = mkdtempSync(join(tmpdir(), "pmacct-test-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
// The Cursor provider lives in a separate, optional repo. Point the bridge at a directory we
// control so a test can toggle "installed" / "not installed" — the default is NOT installed,
// which is what the overwhelming majority of users run.
// The canonical slot-proxy port decides which extension instance publishes the shared files.
// Tests routinely leave an instance listening, so every setup() gets its own port: otherwise
// the first instance would own the port for the whole file and every later publication test
// would silently exercise the non-owner path instead. `reuseSlotProxyPort` is how a test asks
// for the opposite — a second instance contending for a port the first one still holds.
// Stay below the Linux ephemeral range: a concurrent client socket can otherwise
// take the next fixture port, leaving this test without a published models.json.
let nextSlotProxyPort = 21500;
function currentSlotProxyPort(): number {
	return Number(process.env.PI_MULTI_ACCOUNT_SLOT_PROXY_PORT);
}
const CURSOR_ROOT = join(AGENT_DIR, "cursor-provider");
process.env.PI_CURSOR_PROVIDER_ROOT = CURSOR_ROOT;

const CURSOR_PROVIDER_STUB = `export const FALLBACK_MODELS = [
	{ id: "cursor-grok-4.6", name: "Grok 4.6", reasoning: true, input: ["text"] },
	{ id: "composer-2.5", name: "Composer 2.5", reasoning: true, input: ["text"] },
];
export async function ensureCursorProxy() {
	return 41999;
}
export function registerCursorProvider(pi, id, _port, models) {
	pi.registerProvider(id, { name: \`Cursor (\${id})\`, models });
}
`;

// Cursor's OAuth refresh, as the vendored provider exposes it (`auth.ts` next to
// `cursor-shared.ts`). It rotates the refresh token — like Anthropic and Cursor really do —
// and records every call, so a test can prove a token was NOT burned.
const CURSOR_REFRESH_LOG = join(AGENT_DIR, "cursor-refresh-calls.json");
const CURSOR_AUTH_STUB = `import { appendFileSync } from "node:fs";
export async function refreshCursorToken(token) {
	appendFileSync(${JSON.stringify(CURSOR_REFRESH_LOG)}, JSON.stringify(token) + "\\n");
	return { access: "rotated-access:" + token, refresh: "rotated-refresh:" + token, expires: 4102444800000 };
}
`;

function cursorRefreshCalls(): string[] {
	if (!existsSync(CURSOR_REFRESH_LOG)) return [];
	return readFileSync(CURSOR_REFRESH_LOG, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as string);
}

function installCursorProvider() {
	mkdirSync(CURSOR_ROOT, { recursive: true });
	writeFileSync(join(CURSOR_ROOT, "cursor-shared.ts"), CURSOR_PROVIDER_STUB);
	// The forced-refresh path imports this from the SAME root — it used to import it from
	// ~/.pi/agent/git/github.com/ndraiman/pi-cursor-provider/auth.ts, a path that no longer
	// exists for anyone since the provider was vendored (issue #20).
	writeFileSync(join(CURSOR_ROOT, "auth.ts"), CURSOR_AUTH_STUB);
	rmSync(CURSOR_REFRESH_LOG, { force: true });
}

function uninstallCursorProvider() {
	rmSync(CURSOR_ROOT, { recursive: true, force: true });
}

// A Cursor provider that is present but UNLOADABLE is covered in test/cursor-optional.test.ts:
// that case needs a fresh process, because the cursor bridge caches the loaded module and an
// earlier test in this file loads a working stub.

const {
	default: piMultiAccount,
	explicitCliSelections,
	canPersistRefreshedCredentials,
	mergeRefreshedCredentials,
	modelIdentityKey,
	modelQualityBand,
	removeCredentialFromAuthStorage,
	persistRefreshedCredentials,
	sameModelIdentity,
} = (await import("../index.ts")) as {
	default: (pi: any) => void;
	explicitCliSelections: (
		argv?: readonly string[],
	) => { model: boolean; thinking: boolean };
	canPersistRefreshedCredentials: (
		authStorage: any,
		authWritable?: () => boolean,
	) => boolean;
	mergeRefreshedCredentials: (credentials: any, refreshed: any) => any;
	modelIdentityKey: (modelId: string) => string;
	modelQualityBand: (modelId: string, provider?: string) => "apex" | "frontier" | "balanced" | "fast" | undefined;
	removeCredentialFromAuthStorage: (authStorage: any, provider: string) => Promise<boolean>;
	persistRefreshedCredentials: (
		authStorage: any,
		provider: string,
		credential: Record<string, unknown>,
		io?: {
			read?: () => Record<string, any>;
			write?: (data: Record<string, any>) => void;
		},
	) => Promise<boolean>;
	sameModelIdentity: (a: string | undefined, b: string | undefined) => boolean;
};

test("explicit CLI selection detection follows Pi option parsing", () => {
	assert.deepEqual(
		explicitCliSelections([
			"node",
			"pi",
			"--model",
			"openai/gpt-5.5",
			"--thinking",
			"high",
		]),
		{ model: true, thinking: true },
	);
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
		assert.equal(
			explicitCliSelections(["node", "pi", "--thinking", level]).thinking,
			true,
		);
	}
	assert.deepEqual(
		explicitCliSelections([
			"node",
			"pi",
			"--model",
			"openrouter/acme:model/v1.2+fast@2026-09-01:high",
		]),
		{ model: true, thinking: false },
		"a model suffix cannot be classified until the session catalog is available",
	);
	assert.deepEqual(
		explicitCliSelections(["node", "pi", "--thinking", "invalid"]),
		{ model: false, thinking: false },
	);
	assert.deepEqual(
		explicitCliSelections([
			"node",
			"pi",
			"--model",
			"openrouter/acme:model/v1.2+fast@2026-09-01:turbo",
		]),
		{ model: true, thinking: false },
	);
	assert.deepEqual(
		explicitCliSelections(["node", "pi", "--", "--model", "openai/gpt-5.5:high"]),
		{ model: false, thinking: false },
	);
	assert.deepEqual(
		explicitCliSelections(["node", "pi", "--models", "openai/*:high"]),
		{ model: false, thinking: false },
	);
});

test("model identity folds Cursor effort suffixes and the cursor- prefix", () => {
	assert.equal(modelIdentityKey("cursor-grok-4.6-high"), "grok-4.6");
	assert.equal(modelIdentityKey("cursor-grok-4.6"), "grok-4.6");
	assert.equal(modelIdentityKey("grok-4.6"), "grok-4.6");
	assert.equal(modelIdentityKey("cursor-grok-4.6-high-fast"), "grok-4.6");
	assert.ok(sameModelIdentity("cursor-grok-4.6-high", "cursor-grok-4.6"));
	assert.ok(sameModelIdentity("cursor-grok-4.6-high", "grok-4.6"));
	assert.ok(!sameModelIdentity("cursor-grok-4.6", "claude-4-sonnet"));
	assert.ok(!sameModelIdentity("gpt-5.4", "gpt-5.4-mini"));
	assert.ok(!sameModelIdentity("k3", "k3-256k"));
});

test("cross-provider quality bands quarantine Astra/Fable above ordinary frontier", () => {
	assert.equal(modelQualityBand("gpt-6-astra", "openai-codex-account-2"), "apex");
	assert.equal(modelQualityBand("claude-fable-5-1", "anthropic-account-2"), "apex");
	assert.equal(modelQualityBand("anthropic/claude-fable-5.1", "openrouter"), "apex");
	assert.equal(
		modelQualityBand("claude-fable-5-1-high", "cursor"),
		undefined,
		"metadata-divergent Cursor aliases are not calibrated as native Fable peers",
	);
	assert.equal(modelQualityBand("gpt-5.6-sol"), "frontier");
	assert.equal(modelQualityBand("claude-opus-5"), "frontier");
	assert.equal(modelQualityBand("composer-2.5"), "frontier");
	assert.equal(modelQualityBand("qwen3.8-max"), "frontier");
	assert.equal(modelQualityBand("glm-5.2:cloud"), "frontier");
	assert.equal(modelQualityBand("gpt-5.6-terra"), "balanced");
	assert.equal(modelQualityBand("claude-sonnet-4-6"), "balanced");
	assert.equal(modelQualityBand("gpt-5.6-luna"), "fast");
	assert.equal(modelQualityBand("claude-haiku-4-5"), "fast");
});

const AUTH = join(AGENT_DIR, "auth.json");
const PROXY_OAUTH_SIDECAR = join(AGENT_DIR, "pi-multi-account-proxy-oauth.json");
const CONFIG = join(AGENT_DIR, "provider-failover.json");
const STATE = join(AGENT_DIR, "provider-failover-state.json");
const SETTINGS = join(AGENT_DIR, "settings.json");
const MODELS = join(AGENT_DIR, "models.json");
const DEBUG_LOG = join(AGENT_DIR, "provider-failover-debug.log");

function readDebugLog(): Array<Record<string, any>> {
	try {
		return readFileSync(DEBUG_LOG, "utf8")
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l));
	} catch {
		return [];
	}
}

type Credential = {
	type?: string;
	access?: string;
	refresh?: string;
	expires?: number;
	key?: string;
	accountId?: string;
};
type Account = Record<string, Credential>;

function codexAccessToken(
	workspaceId: string,
	accountUserId: string,
	tokenVersion = "1",
): string {
	const payload = Buffer.from(
		JSON.stringify({
			"https://api.openai.com/auth": {
				chatgpt_account_id: workspaceId,
				chatgpt_account_user_id: accountUserId,
			},
		}),
	).toString("base64url");
	return `eyJhbGciOiJub25lIn0.${payload}.${tokenVersion}`;
}

function legacyCodexAccessToken(
	workspaceId: string,
	userId: string,
	tokenVersion = "1",
): string {
	const payload = Buffer.from(
		JSON.stringify({
			"https://api.openai.com/auth": {
				chatgpt_account_id: workspaceId,
				chatgpt_user_id: userId,
			},
		}),
	).toString("base64url");
	return `eyJhbGciOiJub25lIn0.${payload}.${tokenVersion}`;
}

function xaiAccessToken(userId: string, tokenVersion = "1"): string {
	const payload = Buffer.from(
		JSON.stringify({ sub: userId, principal_id: userId }),
	).toString("base64url");
	return `eyJhbGciOiJub25lIn0.${payload}.${tokenVersion}`;
}

const TWO_ACCOUNTS: Account = {
	anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
	"openai-codex-account-2": {
		type: "oauth",
		access: "c-tok-2",
		refresh: "c-ref-2",
		accountId: "codex-2",
	},
};
const ONE_ACCOUNT: Account = {
	anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
};

let messageTimestamp = 1;

function setup(opts: {
	accounts?: Account;
	current?: { provider: string; id: string };
	config?: Record<string, unknown>;
	idle?: boolean;
	aborted?: boolean;
	seedCooldownsMsFromNow?: Record<string, number>;
	seedState?: Record<string, unknown>;
	setModelFailures?: string[];
	setModelBlocks?: () => Promise<void>;
	forceRefreshResults?: Record<
		string,
		| { status: "refreshed" }
		| { status: "terminal"; error: string }
		| { status: "transient"; error: string }
	>;
	compactionAuth?: {
		ok: boolean;
		error?: string;
		apiKey?: string;
		headers?: Record<string, string>;
	};
	compactFn?: (...args: any[]) => Promise<any>;
	/**
	 * A host whose `ctx.compact()` answers through NEITHER callback.
	 *
	 * Not hypothetical: Pi >=0.84.3 reports cancellation through `session_compact_failed`, and
	 * the guard's own `onComplete`/`onError` may never be called. If that leaves the guard's
	 * in-flight flag set, it never asks for another summary for the rest of the session.
	 */
	compactSilent?: boolean;
	contextUsage?: {
		tokens: number | null;
		contextWindow: number;
		percent: number | null;
	};
	continueThrows?: string;
	continueBlocks?: () => Promise<void>;
	omitContinueAgent?: boolean;
	omitSendUserMessage?: boolean;
	/** Reject this many prompt-injection attempts before accepting one. */
	sendUserMessageRejects?: number;
	/** Reject queued custom-message submissions asynchronously. */
	sendMessageRejects?: number;
	/** Models the HOST (Pi) itself publishes for the base Codex provider. */
	hostCodexModels?: string[];
	/** Optional exact host catalog by provider, used for cross-family/apex routing tests. */
	hostModelsByProvider?: Record<string, string[]>;
	/** Accounts Pi does NOT know any model for — logged in, but unusable until configured. */
	unknownProviders?: string[];
	/** The level the SESSION runs at (what `--thinking` / `/thinking` produced). */
	thinkingLevel?: string;
	/** Thinking level Pi applies while changing models, before model_select is emitted. */
	modelSetThinkingLevel?: string;
	/** Deliver a model-induced thinking event before or after model_select. */
	modelThinkingLevelSelectDelivery?: "before" | "after";
	/** Emit setThinkingLevel's fire-and-forget host event, optionally after a prior-handler yield. */
	thinkingLevelSelectDelivery?: "sync" | "delayed";
	/** Highest thinking level a provider's models support — Pi clamps anything above it. */
	thinkingCaps?: Record<string, string>;
	/** Pi settings.json defaultProvider/defaultModel, used after catalog load. */
	settings?: { defaultProvider: string; defaultModel: string };
	/** Simulate a child process launched by pi-subagents. */
	subagentChild?: boolean;
	/** Simulate pi-web's session daemon, which hosts many independent root sessions in one process. */
	piWebHost?: boolean;
	/** Simulate any other multi-session SDK host opting in via the host-neutral switch. */
	independentRoots?: boolean;
	/** Simulate Pi CLI arguments before the extension is loaded. */
	cliArgs?: string[];
	/**
	 * Shape of the host's AuthStorage.
	 *
	 * "pi-0.84" is the REAL surface of pi 0.84.x: `read`/`modify`/`delete`/`list`/`reload`,
	 * and neither the `set()` this extension used to persist with nor a host-side
	 * `forceRefreshProvider`. Every other test uses the convenience stub that provides
	 * `forceRefreshProvider`, which short-circuits the extension's own refresh path.
	 */
	hostAuthStorage?: "pi-0.84";
	/** Keep actual persisted config when constructing a fresh instance for restart regressions. */
	preserveConfig?: boolean;
	/** Contend for the port the previous instance is still listening on, instead of a fresh one. */
	reuseSlotProxyPort?: boolean;
}) {
	if (!opts.reuseSlotProxyPort) {
		process.env.PI_MULTI_ACCOUNT_SLOT_PROXY_PORT = String(nextSlotProxyPort++);
	}
	const accounts = opts.accounts ?? TWO_ACCOUNTS;
	writeFileSync(AUTH, JSON.stringify(accounts));
	if (!opts.preserveConfig) writeFileSync(
		CONFIG,
		JSON.stringify({
			enabled: true,
			autoContinue: true,
			autoDiscover: true,
			autoDiscoverModels: false,
			// Historical guard scenarios explicitly opt in; default-policy cases override this.
			contextGuard: true,
			showUsage: false,
			fallbacks: [],
			...(opts.config ?? {}),
		}),
	);

	if (opts.seedState) {
		writeFileSync(STATE, JSON.stringify(opts.seedState));
	} else if (opts.seedCooldownsMsFromNow) {
		const now = Date.now();
		const exhaustedUntilByProvider: Record<string, number> = {};
		for (const [provider, ms] of Object.entries(opts.seedCooldownsMsFromNow)) {
			exhaustedUntilByProvider[provider] = now + ms;
		}
		writeFileSync(
			STATE,
			JSON.stringify({
				stateVersion: 4,
				exhaustedUntilByProvider,
				lastProbeAtByProvider: {},
				invalidatedByProvider: {},
				lastSwitches: [],
			}),
		);
	} else {
		rmSync(STATE, { force: true });
	}
	if (opts.settings) {
		writeFileSync(SETTINGS, JSON.stringify(opts.settings));
	} else {
		rmSync(SETTINGS, { force: true });
	}

	const known = new Set<string>(
		Object.keys(accounts).filter((id) => !opts.unknownProviders?.includes(id)),
	);
	const registeredModels = new Map<string, any[]>();
	const providerConfigs = new Map<string, any>();
	const mkModel = (provider: string, id: string) => ({ provider, id });
	const rec = {
		sent: [] as Array<{ prompt: string; options?: Record<string, unknown> }>,
		continueCalls: [] as Array<{ options?: Record<string, unknown> }>,
		setModels: [] as string[],
		notifies: [] as string[],
		statuses: [] as Array<{ key: string; value: string | undefined }>,
		compacts: [] as Array<Record<string, unknown>>,
		customMessages: [] as Array<{ message: any; options?: any }>,
		compactionAuthFor: [] as string[],
		thinkingLevels: [] as string[],
		registrations: [] as Array<{
			provider: string;
			models: number | undefined;
			baseUrl: string | undefined;
		}>,
		catalogSnapshots: [] as any[],
		completionRouters: [] as Array<{
			select: (request: any) => any;
			onAttempt?: (attempt: any) => any;
		}>,
		aborts: 0,
		authReloads: 0,
	};
	// Pi's real thinking-level semantics: a single mutable session level, clamped to what the
	// CURRENT model supports, and re-clamped on every model switch (see AgentSession.setModel).
	// That re-clamp is exactly how the level used to drift downward across failovers.
	const THINKING_ORDER = [
		"off",
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	];
	let sessionThinkingLevel = opts.thinkingLevel ?? "high";
	const clampThinking = (level: string) => {
		const cap = opts.thinkingCaps?.[ctx.model?.provider ?? ""];
		if (!cap) return level;
		return THINKING_ORDER.indexOf(level) > THINKING_ORDER.indexOf(cap)
			? cap
			: level;
	};
	let idle = opts.idle ?? true;
	// Pi runs EVERY handler registered for an event, threading the result through for `context`
	// and `message_end`. Keeping only the last one registered (which this fixture used to do) made
	// the harness silently disagree with the host the moment a second handler was added for an
	// event — the interrupted-turn hook stopped being exercised at all. Chain them, like Pi does.
	const events: Record<string, Array<(event: any, ctx?: any) => any>> = {};
	const busEvents = new Map<string, Array<(payload: any) => void>>();
	const commands: Record<string, (args: string, ctx: any) => any> = {};
	const pendingThinkingLevelSelects: Array<{
		delivery: Promise<void>;
		release?: () => void;
	}> = [];

	const ctx: any = {
		model: opts.current
			? mkModel(opts.current.provider, opts.current.id)
			: undefined,
		isIdle: () => idle,
		// The host's ctx.compact(): fire-and-forget, resolves through the callbacks. The guard calls
		// this only at a settled boundary, because the real one begins with an abort().
		compact: (options?: { onComplete?: (r: unknown) => void; onError?: (e: Error) => void }) => {
			rec.compacts.push(options ?? {});
			if (opts.compactSilent) return;
			queueMicrotask(() => options?.onComplete?.({ summary: "test summary" }));
		},
		signal: { aborted: opts.aborted ?? false },
		hasPendingMessages: () => false,
		abort: () => {
			rec.aborts++;
			ctx.signal.aborted = true;
		},
		ui: {
			notify: (message: string) => rec.notifies.push(message),
			setStatus: (key: string, value: string | undefined) =>
				rec.statuses.push({ key, value }),
		},
		modelRegistry: {
			find: (provider: string, id: string) => {
				const models = registeredModels.get(provider);
				if (models) return models.find((model) => model.id === id);
				return known.has(provider) ? mkModel(provider, id) : undefined;
			},
			getProvider: () => ({ streamSimple: async function* () {} }),
			getAll: () =>
				[...known].flatMap((provider) => {
					const hostModels = opts.hostModelsByProvider?.[provider];
					if (hostModels) return hostModels.map((id) => mkModel(provider, id));
					if (opts.hostCodexModels && provider === "openai-codex") {
						return opts.hostCodexModels.map((id) => mkModel(provider, id));
					}
					return (
						registeredModels.get(provider) ?? (provider === 'kimi-coding'
							? [{ ...mkModel(provider,'k3'), api:'anthropic-messages' }]
							: [mkModel(provider, "claude-opus-4-8")])
					);
				}),
			authStorage:
				opts.hostAuthStorage === "pi-0.84"
					? {
							reload: () => {
								rec.authReloads++;
							},
							read: async (provider: string) =>
								JSON.parse(readFileSync(AUTH, "utf8"))[provider],
							list: async () =>
								Object.entries(
									JSON.parse(readFileSync(AUTH, "utf8")) as Record<string, any>,
								).map(([providerId, credential]) => ({
									providerId,
									type: credential.type,
								})),
							modify: async (
								provider: string,
								fn: (current: any) => any | Promise<any>,
							) => {
								const data = JSON.parse(readFileSync(AUTH, "utf8"));
								const next = await fn(data[provider]);
								if (next === undefined) return data[provider];
								writeFileSync(
									AUTH,
									JSON.stringify({ ...data, [provider]: next }, null, 2),
								);
								return next;
							},
							delete: async (provider: string) => {
								const data = JSON.parse(readFileSync(AUTH, "utf8"));
								delete data[provider];
								writeFileSync(AUTH, JSON.stringify(data, null, 2));
							},
							hasAuth: (provider: string) => {
								const entry = JSON.parse(readFileSync(AUTH, "utf8"))[provider];
								return !!(entry?.key || entry?.access);
							},
						}
					: {
							reload: () => {
								rec.authReloads++;
							},
								forceRefreshProvider: async (provider: string) =>
									opts.forceRefreshResults?.[provider] ?? {
										status: "terminal",
										error: "refresh_token_invalidated: session has ended",
									},
								delete: async (provider: string) => {
									const data = JSON.parse(readFileSync(AUTH, "utf8"));
									delete data[provider];
									writeFileSync(AUTH, JSON.stringify(data, null, 2));
								},
								hasAuth: (provider: string) => {
								const entry = JSON.parse(readFileSync(AUTH, "utf8"))[provider];
								return !!(entry?.key || entry?.access);
							},
						},
			getProviderAuthStatus: (provider: string) => ({
				configured: known.has(provider),
			}),
			getApiKeyAndHeaders: async (model: { provider: string; id: string }) => {
				rec.compactionAuthFor.push(`${model.provider}/${model.id}`);
				return (
					opts.compactionAuth ?? { ok: false as const, error: "no key in test" }
				);
			},
		},
		getContextUsage: () => opts.contextUsage,
	};

	const dispatchThinkingLevelSelect = (
		payload: { level: string; previousLevel: string },
		delayed = opts.thinkingLevelSelectDelivery === "delayed",
	) => {
		let release: (() => void) | undefined;
		const gate = delayed
			? new Promise<void>((resolve) => {
					release = resolve;
				})
			: undefined;
		const delivery = (async () => {
			if (gate) await gate;
			for (const handler of events.thinking_level_select ?? [])
				await handler(payload, ctx);
		})();
		pendingThinkingLevelSelects.push({ delivery, release });
		return delivery;
	};

	let sendUserMessageRejects = opts.sendUserMessageRejects ?? 0;
	let sendMessageRejects = opts.sendMessageRejects ?? 0;
	const pi: any = {
		events: {
			on: (name: string, handler: (payload: any) => void) => {
				const handlers = busEvents.get(name) ?? [];
				handlers.push(handler);
				busEvents.set(name, handlers);
			},
			emit: (name: string, payload: any) => {
				if (name === "pi:model-catalog:snapshot:v1") rec.catalogSnapshots.push(payload);
				for (const handler of busEvents.get(name) ?? []) handler(payload);
			},
		},
		registerProvider: (
			nameOrNative: string | any,
			providerConfig?: { models?: any[]; baseUrl?: string },
		) => {
			const native = typeof nameOrNative === "object" ? nameOrNative : undefined;
			const name = native?.id ?? nameOrNative;
			if (native) providerConfig = { ...native, models: native.getModels() };
			known.add(name);
			providerConfigs.set(name, providerConfig);
			rec.registrations.push({
				provider: name,
				models: providerConfig?.models?.length,
				baseUrl: providerConfig?.baseUrl,
			});
			if (providerConfig?.models) {
				registeredModels.set(
					name,
					providerConfig.models.map((model) => ({ ...model, provider: name })),
				);
			}
		},
		registerCommand: (
			name: string,
			options: { handler: (args: string, ctx: any) => any },
		) => {
			commands[name] = options.handler;
		},
		registerCompletionRouter: (router: {
			select: (request: any) => any;
			onAttempt?: (attempt: any) => any;
		}) => {
			rec.completionRouters.push(router);
		},
		on: (event: string, handler: any) => {
			(events[event] ??= []).push(handler);
		},
		setModel: async (model: any) => {
			const previousModel = ctx.model;
			const target = `${model.provider}/${model.id}`;
			rec.setModels.push(target);
			if (opts.setModelFailures?.includes(target)) return false;
			if (opts.setModelBlocks) await opts.setModelBlocks();
			ctx.model = mkModel(model.provider, model.id);
			// Pi applies a model default/clamp before emitting model_select.
			const previousThinkingLevel = sessionThinkingLevel;
			sessionThinkingLevel = opts.modelSetThinkingLevel ?? clampThinking(sessionThinkingLevel);
			if (sessionThinkingLevel !== previousThinkingLevel) {
				const payload = {
					level: sessionThinkingLevel,
					previousLevel: previousThinkingLevel,
				};
				if (opts.modelThinkingLevelSelectDelivery === "after") {
					dispatchThinkingLevelSelect(payload, true);
				} else {
					for (const handler of events.thinking_level_select ?? [])
						await handler(payload, ctx);
				}
			}
			for (const handler of events.model_select ?? [])
				await handler({ model: ctx.model, previousModel, source: "set" }, ctx);
			return true;
		},
		sendUserMessage: async (prompt: string, options?: Record<string, unknown>) => {
			rec.sent.push({ prompt, options });
			if (sendUserMessageRejects > 0) {
				sendUserMessageRejects--;
				throw new Error("Agent is already processing");
			}
		},
		sendMessage: (message: Record<string, unknown>, options?: Record<string, unknown>) => {
			rec.customMessages.push({ message, options });
			if (sendMessageRejects > 0) {
				sendMessageRejects--;
				return Promise.reject(new Error("Host rejected queued custom message"));
			}
			return Promise.resolve();
		},
		continueAgent: async (options?: Record<string, unknown>) => {
			rec.continueCalls.push({ options });
			if (opts.continueThrows) throw new Error(opts.continueThrows);
			if (opts.continueBlocks) await opts.continueBlocks();
		},
		appendEntry: () => {},
		getThinkingLevel: () => sessionThinkingLevel,
		setThinkingLevel: (level: string) => {
			rec.thinkingLevels.push(level); // what the extension ASKED for
			const previousLevel = sessionThinkingLevel;
			sessionThinkingLevel = clampThinking(level); // what the host actually applied
			if (
				opts.thinkingLevelSelectDelivery &&
				sessionThinkingLevel !== previousLevel
			) {
				dispatchThinkingLevelSelect({
					level: sessionThinkingLevel,
					previousLevel,
				});
			}
		},
	};

	// Simulate a host Pi build that predates pi.continueAgent() (seamless in-place resume). The
	// extension must degrade to injecting the continuation prompt, never dead-end with a red error.
	if (opts.omitContinueAgent) delete pi.continueAgent;
	// Simulate a host with no prompt-injection fallback either — the worst case, where the extension
	// can still switch accounts but cannot auto-continue at all.
	if (opts.omitSendUserMessage) delete pi.sendUserMessage;
	// Tests always take this hook so they never import the real compact() (network).
	(pi as any).__testCompactFn = opts.compactFn;

	const previousSubagentChild = process.env.PI_SUBAGENT_CHILD;
	const previousPiWebHost = process.env.PI_WEB_SESSION;
	const previousIndependentRoots = process.env.PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS;
	const previousArgv = process.argv;
	if (opts.subagentChild) process.env.PI_SUBAGENT_CHILD = "1";
	else delete process.env.PI_SUBAGENT_CHILD;
	// Tests run inside whatever process launched the test runner — which may itself be a
	// pi-web session — so the host markers must be scrubbed unless the test opts in.
	if (opts.piWebHost) process.env.PI_WEB_SESSION = "1";
	else delete process.env.PI_WEB_SESSION;
	if (opts.independentRoots) process.env.PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS = "1";
	else delete process.env.PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS;
	process.argv = ["node", "pi", ...(opts.cliArgs ?? [])];
	let initialization: ReturnType<typeof piMultiAccount>;
	try {
		initialization = piMultiAccount(pi);
	} finally {
		process.argv = previousArgv;
		if (previousSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previousSubagentChild;
		if (previousPiWebHost === undefined) delete process.env.PI_WEB_SESSION;
		else process.env.PI_WEB_SESSION = previousPiWebHost;
		if (previousIndependentRoots === undefined) delete process.env.PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS;
		else process.env.PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS = previousIndependentRoots;
	}

	const shutdown = (): Promise<unknown> => fire("session_shutdown");
	const fire = async (event: string, payload: any = {}) => {
		if (event === "session_shutdown") openSessions.delete(shutdown);
		else if (event === "session_start") openSessions.add(shutdown);
		// Real Pi awaits async provider registration before lifecycle delivery.
		await initialization;
		const handlers = events[event];
		if (!handlers || handlers.length === 0) return undefined;
		if (event === "context") {
			let messages = payload?.messages;
			let changed = false;
			for (const handler of handlers) {
				const out = await handler({ ...payload, messages }, ctx);
				if (out?.messages) {
					messages = out.messages;
					changed = true;
				}
			}
			return changed ? { messages } : undefined;
		}
		if (event === "message_end") {
			let message = payload?.message;
			let changed = false;
			for (const handler of handlers) {
				const out = await handler({ ...payload, message }, ctx);
				if (out?.message) {
					message = out.message;
					changed = true;
				}
			}
			return changed ? { message } : undefined;
		}
		let result: any;
		for (const handler of handlers) {
			const out = await handler(payload, ctx);
			if (out !== undefined) {
				result = out;
				if (out?.cancel) return out;
			}
		}
		return result;
	};
	openSessions.add(shutdown);
	const setIdle = (value: boolean) => {
		idle = value;
	};
	const setCurrent = (provider: string, id: string) => {
		ctx.model = mkModel(provider, id);
	};
	const setModel = (provider: string, id: string) =>
		pi.setModel(mkModel(provider, id));
	const readState = () => {
		try {
			return JSON.parse(readFileSync(STATE, "utf8"));
		} catch {
			return {};
		}
	};
	// Stays synchronous on purpose: the host shapes the payload inline, and the tests read the
	// shaped result straight back rather than awaiting it.
	const beforeReq = (payload: unknown) => {
		let result: any;
		for (const handler of events.before_provider_request ?? []) {
			const out = handler({ payload }, ctx);
			if (out !== undefined) result = out;
		}
		return result;
	};
	const command = async (args: string) => {
		await initialization;
		return commands["multi-account"]?.(args, ctx);
	};
	const input = async (text: string, images?: any[]) =>
		fire("input", { type: "input", text, images, source: "interactive" });

	// The level the session is actually running at, and the user changing it via `/thinking`.
	const thinkingLevel = () => sessionThinkingLevel;
	const userSetsThinking = (level: string) => {
		sessionThinkingLevel = clampThinking(level);
	};
	const settleThinkingLevelSelects = async () => {
		while (pendingThinkingLevelSelects.length > 0) {
			const pending = pendingThinkingLevelSelects.splice(0);
			for (const item of pending) item.release?.();
			await Promise.all(pending.map((item) => item.delivery));
		}
	};

	return {
		ctx,
		pi,
		rec,
		fire,
		setIdle,
		setCurrent,
		setModel,
		readState,
		beforeReq,
		command,
		input,
		thinkingLevel,
		userSetsThinking,
		settleThinkingLevelSelects,
		providerConfigs,
		completionRouter: () => rec.completionRouters.at(-1),
		hasHandler: (event: string) => (events[event]?.length ?? 0) > 0,
	};
}

test("startup awaits an offline host registry refresh before continuing after slot publication", async () => {
	const t = setup({ current: { provider: "openai-codex-account-2", id: "gpt-5.5" } });
	let entered = false;
	let release!: () => void;
	const barrier = new Promise<void>(resolve => { release = resolve; });
	t.ctx.modelRegistry.refresh = async (options: unknown) => {
		assert.deepEqual(options, { allowNetwork: false });
		entered = true;
		await barrier;
	};
	let settled = false;
	const startup = t.fire("session_start", {}).then(() => { settled = true; });
	try {
		for (let i = 0; i < 100 && !entered && !settled; i++) await new Promise(resolve => setTimeout(resolve, 2));
		assert.equal(entered, true, "publication must explicitly refresh the host's cached provider configuration");
		assert.equal(settled, false, "startup must await the refresh, not race its first request");
		await t.fire("session_shutdown", {});
		release();
		await startup;
		assert.equal(t.rec.notifies.some((message: string) => message.includes("loaded (")), false,
			"a refresh resolving after shutdown cannot continue startup");
	} finally { release(); await startup; await t.fire("session_shutdown", {}); }
});

test("account picker filters only its UI and uses the model's native thinking default", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, modelSetThinkingLevel: "low", thinkingLevel: "high" });
	t.ctx.hasUI = true;
	t.ctx.modelRegistry.getAvailable = () => t.ctx.modelRegistry.getAll();
	const before = t.ctx.modelRegistry.getAvailable().map((m: any) => `${m.provider}/${m.id}`);
	const provider = t.ctx.model.provider;
	let offered: string[] = [];
	t.ctx.ui.select = async (_title: string, choices: string[]) => { offered = choices; return choices[0]; };
	await t.command("pick");
	assert.deepEqual(offered, [...new Set<string>(before.filter((r: string) => r.startsWith(`${provider}/`)).map((r: string) => r.slice(provider.length + 1)))].sort());
	assert.equal(t.ctx.model.provider, provider);
	assert.equal(t.thinkingLevel(), "low");
	assert.deepEqual(t.ctx.modelRegistry.getAvailable().map((m: any) => `${m.provider}/${m.id}`), before);
});
test("Pi virtual models remain host-owned and never enter account failover", async () => {
	const t = setup({
		current: { provider: "virtual-router", id: "balanced" },
		config: { fallbacks: ["anthropic", "openai-codex-account-2"] },
	});
	t.ctx.model.api = "pi-virtual";
	await t.fire("session_start", {});
	await t.fire("before_agent_start", {});
	await finishError(t, "virtual-router", "balanced", "429 rate limit");
	assert.deepEqual(t.rec.setModels, [], "a virtual selection must remain owned by Pi");

	const originalFind = t.ctx.modelRegistry.find;
	t.ctx.modelRegistry.find = (provider: string, id: string) =>
		provider === "virtual-router"
			? { provider, id, api: "pi-virtual" }
			: originalFind(provider, id);
	await t.command("switch virtual-router/balanced");
	assert.deepEqual(t.rec.setModels, [], "virtual models are not account fallback targets");
	await t.fire("session_shutdown", {});
});


test("cancelled or stale account picker never changes the model", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, thinkingLevel: "high" });
	t.ctx.hasUI = true;
	t.ctx.modelRegistry.getAvailable = () => t.ctx.modelRegistry.getAll();
	const original = t.ctx.model;
	t.ctx.ui.select = async () => undefined;
	await t.command("pick");
	assert.equal(t.ctx.model, original);
	t.ctx.ui.select = async (_title: string, choices: string[]) => { t.setIdle(false); return choices[0]; };
	await t.command("pick");
	assert.equal(t.ctx.model, original);
});

test("save-default persists the actual model and effort without changing other preferences", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, thinkingLevel: "low" });
	t.ctx.cwd = AGENT_DIR;
	writeFileSync(SETTINGS, JSON.stringify({ defaultThinkingLevel: "max", theme: "dark", modelThinkingLevels: { "other/model": "high" } }));
	await t.command("save-default");
	const saved = JSON.parse(readFileSync(SETTINGS, "utf8"));
	assert.equal(saved.defaultProvider, t.ctx.model.provider);
	assert.equal(saved.defaultModel, t.ctx.model.id);
	assert.equal(saved.modelThinkingLevels[`${t.ctx.model.provider}/${t.ctx.model.id}`], "low");
	assert.equal(saved.modelThinkingLevels["other/model"], "high");
	assert.equal(saved.defaultThinkingLevel, "max");
	assert.equal(saved.theme, "dark");
	const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
	const fresh = SettingsManager.create(AGENT_DIR, AGENT_DIR);
	assert.equal(fresh.getModelThinkingLevel(fresh.getDefaultProvider()!, fresh.getDefaultModel()!), "low");
});

test("account controls cannot change a child-owned route or defaults", async () => {
	const t = setup({ subagentChild: true });
	t.ctx.hasUI = true;
	t.ctx.ui.select = async () => { assert.fail("a child must not open the picker"); };
	writeFileSync(SETTINGS, "{}");
	await t.command("pick");
	await t.command("save-default");
	assert.deepEqual(t.rec.setModels, []);
	assert.equal(readFileSync(SETTINGS, "utf8"), "{}");
});

test("save-default rechecks session ownership after loading the host settings API", async () => {
	const t = setup({ thinkingLevel: "high" });
	writeFileSync(SETTINGS, "{}");
	const saving = t.command("save-default");
	t.setIdle(false);
	await saving;
	assert.equal(readFileSync(SETTINGS, "utf8"), "{}");
});

test("account picker ignores a selection after another account takes ownership", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	t.ctx.hasUI = true;
	t.ctx.modelRegistry.getAvailable = () => t.ctx.modelRegistry.getAll();
	t.ctx.ui.select = async (_title: string, choices: string[]) => {
		t.ctx.model = { provider: "openai-codex-account-2", id: "gpt-5.5" };
		return choices[0];
	};
	await t.command("pick");
	assert.deepEqual(t.rec.setModels, []);
});

test("save-default refuses a busy session", async () => {
	const t = setup({ idle: false });
	writeFileSync(SETTINGS, "{}");
	await t.command("save-default");
	assert.equal(readFileSync(SETTINGS, "utf8"), "{}");
});

test("pin controls persist one family preference without selecting or filtering models", async () => {
	const t = setup({ config: { preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] }, pinnedModels: { anthropic: "claude-opus-4-8" }, unrelated: "kept" } });
	const registry = t.ctx.modelRegistry.getAll().map((model: any) => `${model.provider}/${model.id}`);
	const raw = JSON.parse(readFileSync(CONFIG, "utf8")); raw.concurrentRoot = "kept"; raw.pinnedModels.cursor = "cursor-grok-4.6";
	writeFileSync(CONFIG, JSON.stringify(raw));
	await t.command("pin openai-codex-account-2/gpt-5.4");
	assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels, { anthropic: "claude-opus-4-8", cursor: "cursor-grok-4.6", "openai-codex": "gpt-5.4" });
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).concurrentRoot, "kept");
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).unrelated, "kept");
	assert.deepEqual(t.rec.setModels, []);
	assert.deepEqual(t.ctx.modelRegistry.getAll().map((model: any) => `${model.provider}/${model.id}`), registry);
	assert.ok(t.rec.notifies.some(text => /across sibling accounts/.test(text)));
	await t.command("unpin openai-codex-account-2");
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels["openai-codex"], undefined);
	assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).preferredModels["openai-codex"], ["gpt-5.5", "gpt-5.4"]);
	await t.command("unpin openai-codex");
	assert.deepEqual(t.rec.setModels, []);
});

test("pin controls reject busy, child, closed and stale sessions without persisting", async () => {
	for (const opts of [{ idle: false }, { subagentChild: true }]) {
		const t = setup(opts);
		const before = readFileSync(CONFIG, "utf8");
		await t.command("pin openai-codex-account-2/gpt-5.4");
		await t.command("unpin openai-codex");
		await t.command("pins");
		assert.equal(readFileSync(CONFIG, "utf8"), before);
		assert.deepEqual(t.rec.setModels, []);
	}
	const closed = setup({}); await closed.fire("session_shutdown");
	const closedBefore = readFileSync(CONFIG, "utf8");
	await closed.command("pin openai-codex-account-2/gpt-5.4");
	assert.equal(readFileSync(CONFIG, "utf8"), closedBefore);
	const stale = setup({});
	const find = stale.ctx.modelRegistry.find;
	stale.ctx.modelRegistry.find = (provider: string, id: string) => { stale.setIdle(false); return find(provider, id); };
	const staleBefore = readFileSync(CONFIG, "utf8");
	await stale.command("pin openai-codex-account-2/gpt-5.4");
	assert.equal(readFileSync(CONFIG, "utf8"), staleBefore);
	assert.ok(stale.rec.notifies.some(text => /not saved/.test(text)));
});

test("pin controls reject malformed input and host-owned operation models", async () => {
	const t = setup({});
	const before = readFileSync(CONFIG, "utf8");
	for (const command of ["pin", "pin openai-codex", "pin /model", "pin openai-codex/", "pin openai-codex/gpt-5.4 extra", "unpin", "unpin openai-codex/gpt-5.4", "pins extra", "pins list extra"]) {
		await t.command(command); assert.equal(readFileSync(CONFIG, "utf8"), before, command);
	}
	for (const definition of [{ api: "pi-virtual" }, { api: "openai-images", type: "image" }, { api: "fixture-classifier", type: "classifier" }]) {
		t.ctx.modelRegistry.find = (provider: string, id: string) => ({ provider, id, ...definition });
		await t.command("pin virtual-router/model");
		assert.equal(readFileSync(CONFIG, "utf8"), before);
	}
	assert.deepEqual(t.rec.setModels, []);
});

test("pins listing is read-only and missing future models remain persisted", async () => {
	const t = setup({});
	await t.command("pin future-provider/future-model");
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels["future-provider"], "future-model");
	assert.ok(t.rec.notifies.some(text => /currently absent/.test(text)));
	const before = readFileSync(CONFIG, "utf8");
	const registrations = t.rec.registrations.length;
	t.ctx.modelRegistry.authStorage.forceRefreshProvider = async () => { assert.fail("listing must not refresh"); };
	t.setIdle(false);
	await t.command("pins"); await t.command("pins list");
	assert.equal(readFileSync(CONFIG, "utf8"), before);
	assert.equal(t.rec.registrations.length, registrations);
	assert.deepEqual(t.rec.setModels, []);
	assert.deepEqual(t.rec.sent, []);
	assert.ok(t.rec.notifies.at(-1)?.includes("missing from catalog"));
});

test("pin persistence and the existing priority command share one cross-process config lock", async () => {
	const t = setup({ config: { providerPriority: ["cursor"], unrelated: "kept" } });
	const ready = join(AGENT_DIR, "pin-writer-ready"), release = join(AGENT_DIR, "pin-writer-release");
	rmSync(ready, { force: true }); rmSync(release, { force: true });
	const module = import.meta.resolve("../model-pins.ts");
	const code = `import { persistModelPin } from ${JSON.stringify(module)}; import { existsSync, writeFileSync } from 'node:fs';
		let checks=0;const sleeper=new Int32Array(new SharedArrayBuffer(4));persistModelPin(${JSON.stringify(CONFIG)},'anthropic','claude-opus-4-8',()=>{
		 if(++checks===2){writeFileSync(${JSON.stringify(ready)},'ready');const end=Date.now()+5000;while(!existsSync(${JSON.stringify(release)})){if(Date.now()>end)throw Error('release timeout');Atomics.wait(sleeper,0,0,5);}}return true;});`;
	const writer = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
	let stderr = ""; writer.stderr.on("data", chunk => { stderr += chunk; });
	const finished = new Promise<number | null>(resolve => writer.once("close", resolve));
	let unlocker: ReturnType<typeof spawn> | undefined;
	try {
		const end = Date.now() + 5000;
		while (!existsSync(ready)) { if (Date.now() > end) assert.fail("pin writer did not acquire its lock: " + stderr); await wait(5); }
		unlocker = spawn(process.execPath, ["-e", `process.stdout.write('ready');setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(release)},'release'),50)`], { stdio: ["ignore", "pipe", "pipe"] });
		await new Promise<void>((resolve, reject) => { unlocker!.stdout!.once("data", () => resolve()); unlocker!.once("error", reject); });
		await t.command("priority anthropic openai-codex");
		assert.equal(await finished, 0, stderr);
		const disk = JSON.parse(readFileSync(CONFIG, "utf8"));
		assert.equal(disk.pinnedModels.anthropic, "claude-opus-4-8");
		assert.deepEqual(disk.providerPriority, ["anthropic", "openai-codex"]);
		assert.equal(disk.unrelated, "kept");
	} finally { writeFileSync(release, "release"); writer.kill("SIGTERM"); unlocker?.kill("SIGTERM"); rmSync(ready, { force: true }); rmSync(release, { force: true }); }
});

test("a failed pin write preserves the previous runtime preference", async () => {
	const t = setup({ config: { pinnedModels: { "openai-codex": "gpt-5.4" } } });
	writeFileSync(CONFIG, "{invalid");
	await t.command("pin openai-codex-account-2/gpt-5.5");
	assert.equal(readFileSync(CONFIG, "utf8"), "{invalid");
	assert.ok(t.rec.notifies.at(-1)?.includes("not saved"));
	await t.command("pins");
	assert.ok(t.rec.notifies.at(-1)?.includes("gpt-5.4"));
	assert.deepEqual(t.rec.setModels, []);
});

function wait(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function assistantError(provider: string, model: string, errorMessage: string) {
	return {
		role: "assistant",
		content: [],
		provider,
		model,
		stopReason: "error",
		errorMessage,
		timestamp: messageTimestamp++,
	};
}

async function finishError(
	t: ReturnType<typeof setup>,
	provider: string,
	model: string,
	errorMessage: string,
) {
	const message = assistantError(provider, model, errorMessage);
	await t.fire("message_end", { message });
	t.setIdle(true);
	await t.fire("agent_end", { messages: [message] });
	return message;
}

function completionRequest(
	operationId: string,
	attempt: number,
	sessionModel: { provider: string; id: string },
	attempts: any[] = [],
) {
	return {
		operationId,
		purpose: "memory/review",
		attempt,
		maxAttempts: 4,
		deadlineAt: Date.now() + 10_000,
		sessionModel,
		preferredModels: [],
		attempts,
		previous: attempts.at(-1),
	};
}

function completionAttempt(
	operationId: string,
	attempt: number,
	model: { provider: string; id: string },
	options: {
		status?: number;
		stopReason?: string;
		errorMessage?: string;
		dispatched?: boolean;
	} = {},
) {
	return {
		operationId,
		purpose: "memory/review",
		attempt,
		model,
		dispatched: options.dispatched ?? true,
		stopReason: options.stopReason ?? "error",
		errorMessage: options.errorMessage,
		response: options.status === undefined ? undefined : { status: options.status },
	};
}

test("background completion quota fallback shares health without changing the foreground model", async () => {
	const current = { provider: "anthropic", id: "claude-opus-4-8" };
	const t = setup({ current, config: { childProxy: false } });
	await t.fire("session_start");
	const router = t.completionRouter();
	assert.ok(router, "host completion router must be registered");

	const firstDecision = await router.select(completionRequest("quota-op", 1, current));
	assert.deepEqual(firstDecision, { action: "route", model: current });
	const refused = completionAttempt("quota-op", 1, current, {
		status: 429,
		errorMessage: "429 quota exhausted",
	});
	await router.onAttempt?.(refused);
	const secondDecision = await router.select(completionRequest("quota-op", 2, current, [refused]));

	assert.equal(secondDecision.action, "route");
	assert.notEqual(secondDecision.model.provider, current.provider);
	assert.deepEqual(t.ctx.model, current, "background routing must not mutate ctx.model");
	assert.deepEqual(t.rec.setModels, [], "background routing must never call pi.setModel");
	assert.ok(
		(t.readState().exhaustedUntilByProvider?.anthropic ?? 0) > Date.now(),
		"the provider refusal must update shared cooldown state",
	);
});

test("later background completion follows a foreground switch after a local fallback", async () => {
	const current = { provider: "anthropic", id: "claude-opus-4-8" };
	const switched = { provider: "openai-codex-account-2", id: "claude-opus-4-8" };
	const t = setup({ current, config: { childProxy: false } });
	await t.fire("session_start");
	const router = t.completionRouter();
	assert.ok(router);

	const refused = completionAttempt("quota-op", 1, current, {
		status: 429,
		errorMessage: "429 quota exhausted",
	});
	await router.onAttempt?.(refused);
	const fallback = await router.select(completionRequest("quota-op", 2, current, [refused]));
	assert.equal(fallback.action, "route");
	assert.notEqual(fallback.model.provider, current.provider);
	assert.deepEqual(t.ctx.model, current);
	assert.deepEqual(t.rec.setModels, []);

	await t.setModel(switched.provider, switched.id);
	assert.deepEqual(t.ctx.model, switched);

	const later = await router.select(completionRequest("later-op", 1, switched));
	assert.equal(later.action, "route");
	assert.equal(later.model.provider, switched.provider);
	assert.notEqual(later.model.provider, current.provider);
	assert.deepEqual(t.ctx.model, switched, "the later background route must not mutate the switched foreground model");
	assert.deepEqual(t.rec.setModels, [`${switched.provider}/${switched.id}`]);
});

test("fresh OS process repeats background 429 then later foreground switch", async (t) => {
	if (process.env.PI_COMPLETION_FRESH_CHILD === "1") {
		t.skip("this case is the parent spawner, not the child suite");
		return;
	}
	const child = spawn(
		process.execPath,
		[
			"--test",
			"--test-reporter",
			"spec",
			"--test-name-pattern",
			"later background completion follows a foreground switch after a local fallback",
			fileURLToPath(import.meta.url),
		],
		{
			cwd: join(dirname(fileURLToPath(import.meta.url)), ".."),
			env: Object.fromEntries(
				Object.entries({ ...process.env, PI_COMPLETION_FRESH_CHILD: "1" }).filter(
					([key]) => key !== "NODE_TEST_CONTEXT",
				),
			),
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += String(chunk);
	});
	child.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});
	const code = await new Promise<number | null>((resolve, reject) => {
		child.on("error", reject);
		child.on("close", resolve);
	});
	const output = `${stdout}\n${stderr}`;
	assert.equal(code, 0, `fresh-process fixture failed:\n${output}`);
	assert.match(output, /later background completion follows a foreground switch after a local fallback/);
	assert.match(output, /# pass 1|# tests 1|pass 1/);
});

test("background transient retry is same-route once, then falls back instead of looping", async () => {
	const current = { provider: "anthropic", id: "claude-opus-4-8" };
	const t = setup({ current, config: { childProxy: false, transientCooldownMs: 2_000 } });
	await t.fire("session_start");
	const router = t.completionRouter();
	assert.ok(router);

	const first = completionAttempt("transient-op", 1, current, {
		status: 500,
		errorMessage: "500 internal server error",
	});
	await router.onAttempt?.(first);
	const retry = await router.select(completionRequest("transient-op", 2, current, [first]));
	assert.deepEqual(retry, { action: "route", model: current, delayMs: 1_000 });

	const second = completionAttempt("transient-op", 2, current, {
		status: 500,
		errorMessage: "500 internal server error",
	});
	await router.onAttempt?.(second);
	const fallback = await router.select(completionRequest("transient-op", 3, current, [first, second]));
	assert.equal(fallback.action, "route");
	assert.notEqual(fallback.model.provider, current.provider);
	assert.deepEqual(t.ctx.model, current);
	assert.deepEqual(t.rec.setModels, []);
});

test("a background cooldown is visible to a concurrent operation", async () => {
	const current = { provider: "anthropic", id: "claude-opus-4-8" };
	const t = setup({ current, config: { childProxy: false } });
	await t.fire("session_start");
	const router = t.completionRouter();
	assert.ok(router);
	const refused = completionAttempt("first-op", 1, current, {
		status: 429,
		errorMessage: "429 quota exhausted",
	});
	await router.onAttempt?.(refused);

	const otherOperation = await router.select(completionRequest("second-op", 1, current));
	assert.equal(otherOperation.action, "route");
	assert.notEqual(otherOperation.model.provider, current.provider);
	assert.deepEqual(t.ctx.model, current);
});

test("non-provider background failures stop without poisoning route health", async () => {
	const current = { provider: "anthropic", id: "claude-opus-4-8" };
	const t = setup({ current, config: { childProxy: false } });
	await t.fire("session_start");
	const router = t.completionRouter();
	assert.ok(router);
	const malformedConsumerOutcome = completionAttempt("consumer-op", 1, current, {
		errorMessage: "memory schema parse_error: malformed operations",
	});
	await router.onAttempt?.(malformedConsumerOutcome);
	const decision = await router.select(completionRequest("consumer-op", 2, current, [malformedConsumerOutcome]));

	assert.deepEqual(decision, {
		action: "stop",
		reason: "Completion failure is not provider-route evidence (unhandled)",
	});
	assert.equal(t.readState().exhaustedUntilByProvider?.anthropic, undefined);
	assert.deepEqual(t.ctx.model, current);
});

test("Cursor background payloads use the host side-channel session identity", async () => {
	const current = { provider: "cursor", id: "composer-2.5" };
	const t = setup({
		accounts: {
			cursor: {
				type: "oauth",
				access: "cursor-access",
				refresh: "cursor-refresh",
				expires: Date.now() + 60_000,
			},
		},
		current,
		config: { childProxy: false },
	});
	const sideChannelSessionId = "foreground-session:completion:operation-1";

	const shaped = await t.fire("before_provider_request", {
		payload: { model: current.id },
		request: {
			operationId: "operation-1",
			kind: "background",
			purpose: "hermes-memory/auto-review",
			attempt: 1,
			sessionId: sideChannelSessionId,
			model: current,
		},
	});

	assert.equal(shaped.pi_session_id, sideChannelSessionId);
	assert.notEqual(shaped.pi_session_id, t.ctx.sessionManager?.getSessionId?.());
	assert.deepEqual(t.ctx.model, current);
	assert.deepEqual(t.rec.setModels, []);
});

// ---------------------------------------------------------------------------
// Usage footer
// ---------------------------------------------------------------------------

test("usage footer countdown refreshes while the session is idle", async () => {
	const provider = "openai-codex-account-2";
	const now = Date.now();
	const t = setup({
		current: { provider, id: "gpt-5.5" },
		config: { showUsage: true, usageStatusRefreshMs: 20 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				[provider]: {
					provider,
					family: "codex",
					fetchedAt: now,
					primary: { usedPercent: 1, resetAt: now + 61_000 },
				},
			},
			lastSwitches: [],
		},
	});

	await t.fire("session_start");
	const readCountdown = () => {
		const value = t.rec.statuses.at(-1)?.value ?? "";
		const match = /^Codex A2 \| 5h 99% left\/(\d+)m \| (?:\+\d+ ready|no spare)$/.exec(value);
		assert.ok(match, `unexpected footer value: ${JSON.stringify(value)}`);
		return Number(match[1]);
	};
	const first = readCountdown();
	const updatesAfterStart = t.rec.statuses.length;

	// The countdown is minute-granular, so which minute it lands on depends on how long the
	// harness took to boot (that made this assertion flaky). What must hold is that the idle
	// timer keeps repainting the footer and the countdown only ever runs down.
	await wait(1_100);
	assert.ok(
		t.rec.statuses.length > updatesAfterStart,
		"the idle timer must keep repainting the footer",
	);
	assert.ok(
		readCountdown() <= first,
		`the countdown must never run backwards: ${first}m -> ${readCountdown()}m`,
	);
	await t.fire("session_shutdown");
});

test(
	"footer repaints from memory long before the 60s network refresh (host UI reset must not blank it)",
	async () => {
		const provider = "openai-codex-account-2";
		const now = Date.now();
		// Production default: the network refresh is a minute apart. Pi wipes every extension status
		// whenever it resets extension UI, so without a cheap repaint the quota footer stayed blank
		// for up to a minute and looked like it was blinking.
		const t = setup({
			current: { provider, id: "gpt-5.5" },
			config: { showUsage: true, usageStatusRefreshMs: 60_000 },
			seedState: {
				stateVersion: 5,
				exhaustedUntilByProvider: {},
				usageByProvider: {
					[provider]: {
						provider,
						family: "codex",
						fetchedAt: now,
						primary: { usedPercent: 1, resetAt: now + 61_000 },
					},
				},
				lastSwitches: [],
			},
		});
		await t.fire("session_start");
		const afterStart = t.rec.statuses.filter((s) => s.key === "multi-account-quota").length;
		assert.ok(afterStart > 0, "startup must publish the footer");
		await wait(2_600);
		const afterWait = t.rec.statuses.filter((s) => s.key === "multi-account-quota").length;
		assert.ok(
			afterWait > afterStart,
			`the footer must be repainted without waiting for the network refresh: ${afterStart} -> ${afterWait}`,
		);
		const last = t.rec.statuses.filter((s) => s.key === "multi-account-quota").at(-1)?.value;
		assert.match(last ?? "", /Codex A2/, "repaint must keep showing the same quota line");
		await t.fire("session_shutdown");
	},
);

test(
	"background usage refresh discovers an early Codex reset or plan upgrade on every benched account",
	{ concurrency: false },
	async () => {
		const now = Date.now();
		const accounts: Account = {
			"openai-codex-account-2": {
				type: "oauth",
				access: "codex-access-2",
				refresh: "codex-refresh-2",
				accountId: "codex-account-2",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "codex-access-3",
				refresh: "codex-refresh-3",
				accountId: "codex-account-3",
			},
			alibaba: { type: "api_key", key: "qwen-key" },
		};
		const hash = (value: string) =>
			createHash("sha256").update(value).digest("hex").slice(0, 12);
		const staleBlocked = (provider: string, access: string) => ({
			provider,
			family: "codex",
			fetchedAt: now - 60_000,
			credentialHash: hash(access),
			plan: "free",
			primary: {
				usedPercent: 100,
				resetAt: now + 30 * 24 * 60 * 60 * 1000,
			},
		});
		const seenAccountIds: string[] = [];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			seenAccountIds.push(headers.get("ChatGPT-Account-Id") ?? "missing");
			return new Response(
				JSON.stringify({
					plan_type: "pro",
					rate_limit: {
						primary_window: {
							used_percent: 10,
							reset_at: Math.floor((now + 60 * 60 * 1000) / 1000),
						},
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;

		const t = setup({
			accounts,
			current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
			config: {
				showUsage: true,
				usageRefreshMs: 20,
				usageStatusRefreshMs: 60_000,
			},
			seedState: {
				stateVersion: 5,
				exhaustedUntilByProvider: {
					"openai-codex-account-2": now + 6 * 60 * 60 * 1000,
					"openai-codex-account-3": now + 6 * 60 * 60 * 1000,
				},
				exhaustedUntilByModel: {},
				lastProbeAtByProvider: {},
				invalidatedByProvider: {},
				usageByProvider: {
					"openai-codex-account-2": staleBlocked(
						"openai-codex-account-2",
						"codex-access-2",
					),
					"openai-codex-account-3": staleBlocked(
						"openai-codex-account-3",
						"codex-access-3",
					),
				},
				lastSwitches: [],
			},
		});

		try {
			await t.fire("session_start");
			assert.deepEqual(seenAccountIds.sort(), [
				"codex-account-2",
				"codex-account-3",
			]);
			const state = t.readState();
			assert.equal(
				state.usageByProvider["openai-codex-account-2"].primary.usedPercent,
				10,
			);
			assert.equal(
				state.usageByProvider["openai-codex-account-3"].plan,
				"pro",
			);
			assert.deepEqual(
				t.rec.setModels,
				[],
				"startup must refresh the upgraded current account before switching away from it",
			);
			assert.ok(
				!state.exhaustedUntilByProvider?.["openai-codex-account-2"] &&
					!state.exhaustedUntilByProvider?.["openai-codex-account-3"],
				"fresh headroom after a plan change must clear both stale cooldowns",
			);
		} finally {
			await t.fire("session_shutdown");
			globalThis.fetch = originalFetch;
		}
	},
);

test(
	"startup refreshes active xAI usage and survives a concurrent OAuth rotation",
	{ concurrency: false },
	async () => {
		const now = Date.now();
		const staleAccess = xaiAccessToken("xai-user-123", "stale");
		const winnerAccess = xaiAccessToken("xai-user-123", "race-winner");
		const freshAccess = xaiAccessToken("xai-user-123", "fresh");
		let billingRequests = 0;
		let refreshRequests = 0;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url === XAI_SUBSCRIPTION_USAGE_URL) {
				billingRequests++;
				const headers = new Headers(init?.headers);
				assert.equal(headers.get("x-userid"), "xai-user-123");
				if (billingRequests === 1) return new Response("{}", { status: 401 });
				assert.equal(headers.get("Authorization"), `Bearer ${winnerAccess}`);
				return new Response(
					JSON.stringify({
						config: {
							creditUsagePercent: 25,
							currentPeriod: {
								start: new Date(now - 86_400_000).toISOString(),
								end: new Date(now + 6 * 86_400_000).toISOString(),
							},
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "https://auth.x.ai/oauth2/token") {
				refreshRequests++;
				assert.equal(init?.method, "POST");
				const body = String(init?.body);
				assert.match(body, /grant_type=refresh_token/);
				if (refreshRequests === 1) {
					assert.match(body, /refresh_token=xai-refresh/);
					writeFileSync(
						AUTH,
						JSON.stringify({
							xai: {
								type: "oauth",
								access: winnerAccess,
								refresh: "winner-refresh",
							},
						}),
					);
					return new Response(
						JSON.stringify({ error: "invalid_grant" }),
						{ status: 400, headers: { "content-type": "application/json" } },
					);
				}
				assert.match(body, /refresh_token=winner-refresh/);
				return new Response(
					JSON.stringify({
						access_token: freshAccess,
						refresh_token: "rotated-xai-refresh",
						expires_in: 3_600,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			throw new Error(`unexpected request: ${url}`);
		}) as typeof fetch;

		const t = setup({
			accounts: {
				xai: {
					type: "oauth",
					access: staleAccess,
					refresh: "xai-refresh",
				},
			},
			current: { provider: "xai", id: "grok-4.6" },
			config: { showUsage: true },
			hostAuthStorage: "pi-0.84",
		});

		try {
			await t.fire("session_start");
			assert.equal(billingRequests, 2, "the 401 must be retried with fresh OAuth");
			assert.equal(
				refreshRequests,
				1,
				"invalid_grant must adopt the actual newer login, not spend its refresh token again",
			);
			const stored = JSON.parse(readFileSync(AUTH, "utf8")).xai;
			assert.equal(stored.access, winnerAccess);
			assert.equal(stored.refresh, "winner-refresh");
			assert.ok(
				t.rec.statuses.some(
					({ value }) =>
						typeof value === "string" &&
						value.includes("xAI") &&
						value.includes("75% left"),
				),
				`startup must populate the xAI footer; statuses=${JSON.stringify(t.rec.statuses)}`,
			);
		} finally {
			await t.fire("session_shutdown");
			globalThis.fetch = originalFetch;
		}
	},
);

test(
	"xAI limits can be requested while the footer is disabled",
	{ concurrency: false },
	async () => {
		const now = Date.now();
		let billingRequests = 0;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request) => {
			assert.equal(String(input), XAI_SUBSCRIPTION_USAGE_URL);
			billingRequests++;
			return new Response(
				JSON.stringify({
					config: {
						creditUsagePercent: 25,
						currentPeriod: {
							start: new Date(now - 86_400_000).toISOString(),
							end: new Date(now + 6 * 86_400_000).toISOString(),
						},
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;
		const t = setup({
			accounts: {
				xai: {
					type: "oauth",
					access: xaiAccessToken("xai-user-123"),
					refresh: "xai-refresh",
				},
			},
			current: { provider: "xai", id: "grok-4.6" },
			config: { showUsage: false },
		});

		try {
			await t.fire("session_start");
			await t.command("limits");
			assert.equal(billingRequests, 1);
			assert.ok(
				t.rec.notifies.some(
					(message) => message.includes("Limits for xAI") && message.includes("75% left"),
				),
				`limits must work independently of the footer; notifies=${t.rec.notifies.join(" | ")}`,
			);
		} finally {
			await t.fire("session_shutdown");
			globalThis.fetch = originalFetch;
		}
	},
);

// ---------------------------------------------------------------------------
// One final error -> one decision
// ---------------------------------------------------------------------------

test("HTTP retry responses never switch early; one final 429 switches exactly once", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
	});
	await t.fire("agent_start");
	for (let attempt = 0; attempt < 4; attempt++) {
		await t.fire("after_provider_response", {
			status: 429,
			headers: { "retry-after": "60" },
		});
	}
	assert.equal(
		t.rec.setModels.length,
		0,
		"must not mutate the active model while Pi is retrying HTTP",
	);

	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		'429 {"type":"rate_limit_error"}',
	);
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"the interrupted task should resume once with existing context",
	);
	assert.equal(t.rec.sent.length, 0, "must not inject a fake user message");
});

test("cross-family failover picks the target provider's default model, not the source model id", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "codex-1",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.deepEqual(t.rec.setModels, ["openai-codex/gpt-5.5"]);
});

test("Anthropic third-party extra-usage 400 is a limit, not a request bug", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		'400 {"type":"error","error":{"type":"invalid_request_error","message":"Third-party apps now draw from your extra usage, not your plan limits"}}',
	);
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);
});

test("Cursor resource_exhausted (gRPC quota) is a limit, so failover moves off the spent account", async () => {
	const t = setup({
		current: { provider: "cursor", id: "cursor-grok-4.6" },
	});
	await finishError(
		t,
		"cursor",
		"cursor-grok-4.6",
		"Connect error resource_exhausted: Error",
	);
	// Must have switched away from the spent Cursor account — not died in place.
	assert.ok(
		t.rec.setModels.length > 0 && t.rec.setModels[0] !== "cursor/cursor-grok-4.6",
		`resource_exhausted must trigger failover, got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("failover resumes with existing context instead of injecting a user message", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
	});
	await t.fire("before_agent_start", {
		prompt: "Refactor the auth module and add tests",
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"must resume on the new provider",
	);
	assert.equal(
		t.rec.sent.length,
		0,
		"must not inject a continuation user message",
	);
});

test("the failed assistant provider is authoritative even if ctx.model changed", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	t.setCurrent("openai-codex-account-2", "gpt-5.5");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const state = t.readState();
	assert.ok(
		state.exhaustedUntilByProvider?.anthropic,
		"the provider named by the assistant error is cooled down",
	);
	assert.ok(
		!state.exhaustedUntilByProvider?.["openai-codex-account-2"],
		"the current ctx provider is not falsely blamed",
	);
});

test("a manual model selection does not disable failover for a real limit", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("model_select", {
		model: { provider: "anthropic", id: "claude-opus-4-8" },
		previousModel: undefined,
		source: "set",
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(
		t.rec.setModels.length,
		1,
		"a real 429 must still rotate after a manual selection",
	);
});

test("the same final assistant error is handled only once", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoContinue: false },
	});
	const message = assistantError(
		"anthropic",
		"claude-opus-4-8",
		"401 authentication_error",
	);
	await t.fire("message_end", { message });
	await t.fire("message_end", { message });
	assert.ok(
		!t.readState().invalidatedByProvider?.anthropic,
		"one event delivered twice must still count as one 401",
	);
});

// ---------------------------------------------------------------------------
// Cooldowns, ordering, and duplicate accounts
// ---------------------------------------------------------------------------

test("picks a fresh account and skips one that is still on cooldown", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-3/gpt-5.5"]);
});

test("no-fallback warning reports invalidated accounts separately from cooldowns", async () => {
	const deadAccess = "dead-2";
	const deadTokenHash = createHash("sha256")
		.update(deadAccess)
		.digest("hex")
		.slice(0, 12);
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: deadAccess,
				refresh: "dead-r",
				accountId: "dead-account",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "cooldown-3",
				refresh: "cooldown-r",
				accountId: "cooldown-account",
			},
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: false,
			autoDiscover: false,
			fallbacks: [
				"anthropic",
				"openai-codex-account-2",
				"openai-codex-account-3",
			],
		},
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {
				"openai-codex-account-2": Date.now() + 365 * 24 * 60 * 60 * 1000,
				"openai-codex-account-3": Date.now() + 60 * 60 * 1000,
			},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {
				"openai-codex-account-2": {
					tokenHash: deadTokenHash,
					at: Date.now(),
					reason: "OAuth refresh failed permanently: OpenAI",
				},
			},
			lastSwitches: [],
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	const warning = t.rec.notifies.find((message) =>
		message.includes("no immediately available fallback"),
	);
	assert.ok(warning);
	assert.ok(warning.includes("openai-codex-account-3"));
	assert.ok(
		warning.includes("Invalidated (need re-login): openai-codex-account-2"),
	);
	assert.ok(!warning.includes("Cooldowns: openai-codex-account-2"));
});

test("same Codex workspace membership in two slots is one rotation account and shares cooldown", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex": {
			type: "oauth",
			access: codexAccessToken("shared-workspace", "membership-a", "base"),
			refresh: "base-r",
			accountId: "shared-workspace",
		},
		"openai-codex-account-2": {
			type: "oauth",
			access: codexAccessToken("other-workspace", "membership-b", "other"),
			refresh: "other-r",
			accountId: "other-workspace",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: codexAccessToken("shared-workspace", "membership-a", "refreshed"),
			refresh: "duplicate-r",
			accountId: "shared-workspace",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: {
			fallbacks: [
				"openai-codex",
				"openai-codex-account-3",
				"openai-codex-account-2",
				"anthropic",
			],
			autoContinue: false,
		},
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 usage_limit_reached");
	assert.equal(
		t.rec.setModels[0],
		"openai-codex-account-2/gpt-5.5",
		"duplicate slot must be skipped",
	);
	const state = t.readState();
	assert.ok(state.exhaustedUntilByProvider?.["openai-codex"]);
	assert.ok(
		state.exhaustedUntilByProvider?.["openai-codex-account-3"],
		"all slots for the real account share cooldown",
	);
});

test("different users in the same Codex workspace remain distinct rotation accounts", async () => {
	const workspace = "shared-team-workspace";
	const t = setup({
		accounts: {
			"openai-codex": {
				type: "oauth",
				access: codexAccessToken(workspace, "membership-alice"),
				refresh: "alice-r",
				accountId: workspace,
			},
			"openai-codex-account-2": {
				type: "oauth",
				access: codexAccessToken(workspace, "membership-bob"),
				refresh: "bob-r",
				accountId: workspace,
			},
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: {
			fallbacks: ["openai-codex", "openai-codex-account-2"],
			autoContinue: false,
		},
	});

	await finishError(t, "openai-codex", "gpt-5.5", "429 usage_limit_reached");
	assert.equal(
		t.rec.setModels[0],
		"openai-codex-account-2/gpt-5.5",
		"a second user in the same workspace must remain available as a fallback",
	);
	assert.ok(t.readState().exhaustedUntilByProvider?.["openai-codex"]);
	assert.ok(
		!t.readState().exhaustedUntilByProvider?.["openai-codex-account-2"],
		"one workspace member's cooldown must not fan out to another member",
	);
});

test("documented Codex user + workspace claims distinguish legacy workspace memberships", async () => {
	const workspace = "shared-team-workspace";
	const t = setup({
		accounts: {
			"openai-codex": {
				type: "oauth",
				access: legacyCodexAccessToken(workspace, "user-alice"),
				refresh: "alice-r",
				accountId: workspace,
			},
			"openai-codex-account-2": {
				type: "oauth",
				access: legacyCodexAccessToken(workspace, "user-bob"),
				refresh: "bob-r",
				accountId: workspace,
			},
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: {
			fallbacks: ["openai-codex", "openai-codex-account-2"],
			autoContinue: false,
		},
	});

	await finishError(t, "openai-codex", "gpt-5.5", "429 usage_limit_reached");
	assert.equal(t.rec.setModels[0], "openai-codex-account-2/gpt-5.5");
});

test("session start reports deterministic duplicate account slots", async () => {
	const accounts: Account = {
		"openai-codex": {
			type: "oauth",
			access: codexAccessToken("shared-workspace", "membership-a", "base"),
			refresh: "base-r",
			accountId: "shared-workspace",
		},
		"openai-codex-account-2": {
			type: "oauth",
			access: codexAccessToken("shared-workspace", "membership-a", "refreshed"),
			refresh: "duplicate-r",
			accountId: "shared-workspace",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-5.5" },
	});
	await t.fire("session_start", { reason: "startup" });
	assert.ok(
		t.rec.notifies.some((message) =>
			message.includes("openai-codex-account-2 duplicates openai-codex"),
		),
		"the user should be told which redundant slot to replace",
	);
});

test("an activation failure is retried after auth reload, cooled briefly, and skipped", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		setModelFailures: ["openai-codex-account-2/gpt-5.5"],
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.deepEqual(t.rec.setModels, [
		"openai-codex-account-2/gpt-5.5",
		"openai-codex-account-2/gpt-5.5",
		"openai-codex-account-3/gpt-5.5",
	]);
	assert.ok(t.readState().exhaustedUntilByProvider?.["openai-codex-account-2"]);
	assert.ok(!t.readState().invalidatedByProvider?.["openai-codex-account-2"]);
});

test("v3 one-year poisoned invalidations are removed during migration", () => {
	const now = Date.now();
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 3,
			exhaustedUntilByProvider: {
				anthropic: now + 60_000,
				"openai-codex-account-2": now + 365 * 24 * 60 * 60 * 1000,
			},
			invalidatedByProvider: {
				"openai-codex-account-2": {
					tokenHash: "old",
					at: now,
					reason: "401 terminated",
				},
			},
		},
	});
	const state = t.readState();
	assert.equal(state.stateVersion, 5);
	assert.ok(
		state.exhaustedUntilByProvider?.anthropic,
		"plausible quota cooldown is retained",
	);
	assert.ok(
		!state.exhaustedUntilByProvider?.["openai-codex-account-2"],
		"one-year poison is removed",
	);
	assert.deepEqual(state.invalidatedByProvider, {});
});

test("re-login clears a persisted invalidation when the slot credential changes", () => {
	const provider = "openai-codex-account-2";
	const oldTokenHash = createHash("sha256")
		.update("old-access")
		.digest("hex")
		.slice(0, 12);
	const t = setup({
		accounts: {
			[provider]: {
				type: "oauth",
				access: "new-access",
				refresh: "new-refresh",
				accountId: "codex-2",
			},
		},
		current: { provider, id: "gpt-5.5" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {
				[provider]: Date.now() + 365 * 24 * 60 * 60 * 1000,
			},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {
				[provider]: {
					tokenHash: oldTokenHash,
					at: Date.now(),
					reason: "refresh token invalidated",
				},
			},
			lastSwitches: [],
		},
	});
	const state = t.readState();
	assert.ok(!state.invalidatedByProvider?.[provider]);
	assert.ok(!state.exhaustedUntilByProvider?.[provider]);
});

// ---------------------------------------------------------------------------
// Auth failures are counted per final assistant message
// ---------------------------------------------------------------------------

test("one final 401 is counted once, does not invalidate OAuth, and fails over", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	for (let attempt = 0; attempt < 3; attempt++) {
		await t.fire("after_provider_response", { status: 401, headers: {} });
	}
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"401 authentication_error",
	);
	const state = t.readState();
	assert.ok(
		!state.invalidatedByProvider?.anthropic,
		"one request must not become three auth failures",
	);
	assert.equal(
		t.rec.setModels.length,
		1,
		"the current task should continue on another account",
	);
});

test("an explicitly invalidated OAuth token is removed immediately and failover continues", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "dead-2",
			refresh: "refresh-2",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "live-4",
			refresh: "refresh-4",
			accountId: "codex-4",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: {
			autoContinue: false,
			autoDiscover: false,
			fallbacks: [
				"openai-codex-account-2",
				"openai-codex-account-4",
				"anthropic",
			],
		},
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Your authentication token has been invalidated. Please try signing in again.",
	);
	assert.ok(t.readState().invalidatedByProvider?.["openai-codex-account-2"]);
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-4/gpt-5.5"]);
	assert.ok(
		t.rec.notifies.some(
			(message) =>
				message.includes("Run /login") &&
				message.includes("openai-codex-account-2"),
		),
	);
});

test("old cached Codex allowlists acquire explicit native denials without a catalog probe", async () => {
	const providers = ["openai-codex-account-2", "openai-codex-account-4"];
	const cached = { id: "gpt-6-astra", name: "Owned cached model", reasoning: true,
		thinkingLevelMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
		input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 321000, maxTokens: 8123 };
	const t = setup({ accounts: Object.fromEntries(providers.map((p, i) => [p,
		{ type: "oauth", access: `fixture-${i}`, refresh: `refresh-${i}`, accountId: `owned-${i}` }])) as Account,
		current: { provider: providers[0], id: cached.id },
		config: { childProxy: false, autoDiscoverModels: true, showUsage: false },
		seedState: { stateVersion: 5, codexModelCatalogByProvider: Object.fromEntries(providers.map(p => [p, { fetchedAt: Date.now(), models: [cached] }])) },
	});
	const oldFetch = globalThis.fetch; let probes = 0;
	globalThis.fetch = (async () => { probes++; throw new Error("Cached-model test forbids provider/catalog requests"); }) as typeof fetch;
	try {
		await t.fire("session_start");
		await wait(20);
		for (const provider of providers) {
			const model = t.ctx.modelRegistry.find(provider, cached.id);
			assert.equal(model?.contextWindow, 321000, "must exercise the cached model, not a static replacement");
			assert.equal(model?.thinkingLevelMap?.off, null);
			assert.equal(model?.thinkingLevelMap?.minimal, "low");
		}
		assert.equal(probes, 0, "use the existing closed catalog contract, not a token-spending live recheck");
	} finally { globalThis.fetch = oldFetch; await t.fire("session_shutdown"); }
});

for (const transportDiagnostic of [false, true]) test(`an expired access-token verdict rotates on the read-only native facade (transport diagnostic=${transportDiagnostic})`, async () => {
	const provider = "openai-codex-account-2", fallback = "openai-codex-account-4", model = "gpt-6.1-sol";
	const t = setup({
		accounts: {
			[provider]: { type: "oauth", access: "expired-wire-token", refresh: "retained-refresh", accountId: "codex-expired" },
			[fallback]: { type: "oauth", access: "healthy-token", refresh: "healthy-refresh", accountId: "codex-healthy" },
		},
		current: { provider, id: model },
		config: { childProxy: false, pinnedModels: { "openai-codex": model } },
	});
	// Supply the native base catalog explicitly; this harness otherwise only
	// advertises its historical gpt-5.5 fixture to registered sibling slots.
	const getAll = t.ctx.modelRegistry.getAll;
	t.ctx.modelRegistry.getAll = () => [...getAll(), { provider: "openai-codex", id: model }];
	// Native1.1 exposes a read-only ModelRegistry facade, not AuthStorage.
	delete (t.ctx.modelRegistry as any).authStorage;
	try {
		await t.fire("session_start");
		assert.ok(t.ctx.modelRegistry.find(fallback, model), "same-model sibling must actually be catalogued");
		const message = {
			...assistantError(provider, model, "Provided authentication token is expired. Please try signing in again."),
			...(transportDiagnostic ? { diagnostics: [{ error: { message: "WebSocket error" } }] } : {}),
		};
		await t.fire("message_end", { message });
		t.setIdle(true);
		await t.fire("agent_end", { messages: [message] });
		assert.deepEqual(t.rec.setModels, [`${fallback}/${model}`]);
		assert.equal(t.rec.continueCalls.length, 1, "resume once on the selected healthy sibling");
		assert.equal(t.readState().pendingFrom, undefined, "no stale temporary same-account retry");
		assert.equal(t.readState().invalidatedByProvider?.[provider], undefined, "an expired access token does not revoke the refreshable account");
		assert.ok((t.readState().exhaustedUntilByProvider?.[provider] ?? 0) > Date.now());
		assert.ok(!t.rec.notifies.some((notice) => notice.includes("Provider retry: temporary error")));
	} finally { await t.fire("session_shutdown"); }
});

test("an explicit expired access token uses one supported refresh before same-account continuation", async () => {
	const provider = "openai-codex-account-2", model = "gpt-6.1-sol";
	const t = setup({
		accounts: {
			[provider]: { type: "oauth", access: "expired-token", refresh: "working-refresh", accountId: "codex-expired" },
			"openai-codex-account-4": { type: "oauth", access: "healthy-token", refresh: "healthy-refresh", accountId: "codex-healthy" },
		}, current: { provider, id: model }, config: { childProxy: false },
	});
	let refreshes = 0;
	t.ctx.modelRegistry.authStorage.forceRefreshProvider = async () => { refreshes++; return { status: "refreshed" }; };
	try {
		await finishError(t, provider, model, "Provided authentication token is expired. Please try signing in again.");
		assert.equal(refreshes, 1);
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(t.rec.continueCalls.length, 1);
		assert.equal(t.readState().invalidatedByProvider?.[provider], undefined);
	} finally { await t.fire("session_shutdown"); }
});

test("an early-invalidated access token is force-refreshed and retried on the same account", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "stale-2",
			refresh: "working-refresh-2",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "live-4",
			refresh: "refresh-4",
			accountId: "codex-4",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		forceRefreshResults: { "openai-codex-account-2": { status: "refreshed" } },
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Your authentication token has been invalidated. Please try signing in again.",
	);
	assert.deepEqual(
		t.rec.setModels,
		[],
		"a successful refresh must stay on the same account",
	);
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"the interrupted task should retry once with the refreshed token",
	);
	assert.equal(t.rec.sent.length, 0);
	assert.ok(!t.readState().invalidatedByProvider?.["openai-codex-account-2"]);
	assert.ok(
		t.rec.notifies.some((message) =>
			message.includes("refreshed successfully"),
		),
	);
});

test("a temporary forced-refresh failure cools the slot without permanently invalidating it", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "stale-2",
			refresh: "working-refresh-2",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "live-4",
			refresh: "refresh-4",
			accountId: "codex-4",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { autoContinue: false },
		forceRefreshResults: {
			"openai-codex-account-2": {
				status: "transient",
				error: "network timeout",
			},
		},
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Your authentication token has been invalidated. Please try signing in again.",
	);
	assert.ok(!t.readState().invalidatedByProvider?.["openai-codex-account-2"]);
	assert.ok(t.readState().exhaustedUntilByProvider?.["openai-codex-account-2"]);
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-4/gpt-5.5"]);
});

test("usage footer survives an OAuth token rotation instead of blanking", async () => {
	// Real report: the quota footer showed nothing for the current Codex account even though fresh
	// usage was stored. One cause: the OAuth access token rotates, so the snapshot's credentialHash
	// no longer matches and cachedUsage() rejected it — leaving the footer blank. For DISPLAY we now
	// fall back to the last stored snapshot: a slightly stale "% left" beats an empty footer.
	const now = Date.now();
	const t = setup({
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "rotated-live-token",
				refresh: "r",
				accountId: "c2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { showUsage: true },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					// Hash from the PREVIOUS token — no longer matches the rotated one above.
					credentialHash: "stale-hash-from-old-token",
					primary: { usedPercent: 98, resetAt: now + 3_600_000 },
					secondary: { usedPercent: 32, resetAt: now + 7 * 86_400_000 },
					plan: "plus",
				},
			},
		},
	});
	await t.fire("agent_start");
	const footer = t.rec.statuses
		.filter((s) => s.key === "multi-account-quota")
		.map((s) => s.value);
	assert.ok(
		footer.some(
			(v) => typeof v === "string" && v.includes("Codex") && v.includes("left"),
		),
		`footer must still show usage after a token rotation; got ${JSON.stringify(footer)}`,
	);
});

test("Qwen shows live availability / rate-limit status (it has no quota API)", async () => {
	// Alibaba publishes no usage/quota endpoint, so instead of a useless "no usage endpoint" the
	// status must show the account's real live state: available now, or rate-limited until recovery.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			alibaba: { type: "api_key", key: "sk-qwen" },
		},
		current: { provider: "alibaba", id: "qwen3.7-max" },
	});
	await t.fire("session_start");
	await t.command("status");
	assert.ok(
		t.rec.notifies.some((m) => m.includes("Qwen/Alibaba | available")),
		`available before any limit; notifies=${t.rec.notifies.join(" | ")}`,
	);

	// A caught 429 cools alibaba → its status must now read rate-limited, not "available".
	await finishError(t, "alibaba", "qwen3.7-max", "usage limit reached");
	t.setCurrent("alibaba", "qwen3.7-max");
	t.rec.notifies.length = 0;
	await t.command("status");
	assert.ok(
		t.rec.notifies.some((m) => /Qwen\/Alibaba \| rate-limited/.test(m)),
		`rate-limited after a 429; notifies=${t.rec.notifies.join(" | ")}`,
	);
});

test("Qwen requests rewrite the OpenAI-only 'developer' role to 'system'", async () => {
	// Real report: with a WORKING alibaba key, turns routed to Qwen failed with
	// `400 invalid_parameter_error: developer is not one of ['system',...]`. Pi sends the system
	// instructions as the OpenAI-only `developer` role; Qwen's compatible-mode API rejects it.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			alibaba: { type: "api_key", key: "sk-qwen" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "alibaba", id: "qwen3.7-max" },
	});
	await t.fire("session_start");

	const qwenPayload = {
		messages: [
			{ role: "developer", content: "You are helpful." },
			{ role: "user", content: "hi" },
		],
	};
	t.beforeReq(qwenPayload);
	assert.equal(
		qwenPayload.messages[0].role,
		"system",
		"Qwen must never receive the `developer` role",
	);

	// Codex/OpenAI DOES support `developer` — it must be left untouched there.
	t.setCurrent("openai-codex-account-2", "gpt-5.5");
	const codexPayload = {
		messages: [
			{ role: "developer", content: "You are helpful." },
			{ role: "user", content: "hi" },
		],
	};
	t.beforeReq(codexPayload);
	assert.equal(
		codexPayload.messages[0].role,
		"developer",
		"non-Qwen providers keep the developer role",
	);
});

test("explicit re-selection of the active slot with multiple models does not cool or rotate it", async () => {
	const provider = "openai-codex-account-8", id = "gpt-6-luna";
	const t = setup({ current: { provider, id },
		accounts: { [provider]: { type: "oauth", access: "a", refresh: "r", accountId: "one" } },
		hostCodexModels: ["gpt-6-sol", id], config: { childProxy: false, preferLatestModel: false,
			preferredModels: { "openai-codex": ["gpt-6-sol", id] } } });
	try {
		await t.fire("session_start");
		t.rec.setModels.length = 0;
		await t.command(`switch ${provider}`);
		assert.match(t.rec.notifies.at(-1) ?? "", /already on openai-codex-account-8\/gpt-6-luna/);
		assert.deepEqual(t.rec.setModels, []);
		assert.ok(!(t.readState().exhaustedUntilByProvider?.[provider] > Date.now()));
		await t.command(`switch ${provider}/gpt-6-sol`);
		assert.equal(t.rec.setModels.at(-1), `${provider}/gpt-6-sol`);
	} finally { await t.fire("session_shutdown"); }
});

test("manual switch revives a stuck invalidation and selects the account", async () => {
	// Real report: `/multi-account switch alibaba` answered "no usable model, make sure it is logged
	// in" for a freshly-keyed account. Cause: the slot was invalidated earlier (e.g. by the wrong
	// Qwen endpoint, since fixed). markInvalid stored the CURRENT key's hash, so the hash-based
	// auto-revive never fires while the key is unchanged — the invalidation is permanent even though
	// its cause is gone. An explicit switch is the user overriding that: it must revive and select.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			alibaba: { type: "api_key", key: "fresh-qwen-key" },
		},
		current: { provider: "alibaba", id: "qwen3.7-max" },
	});
	await t.fire("session_start");
	// Terminally invalidate alibaba WITHOUT changing its key → the invalidation sticks across
	// discovery (currentHash === record.tokenHash), reproducing the stuck state.
	await finishError(t, "alibaba", "qwen3.7-max", "invalid api key");
	assert.ok(
		t.readState().invalidatedByProvider?.alibaba,
		"precondition: alibaba is stuck-invalidated with its current key",
	);
	t.rec.setModels.length = 0;
	t.setCurrent("anthropic", "claude-opus-4-8");
	await t.command("switch alibaba");
	assert.ok(
		!t.readState().invalidatedByProvider?.alibaba,
		"explicit switch must clear the stuck invalidation",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("alibaba/")),
		`explicit switch must actually select alibaba; setModels=${t.rec.setModels.join(",")}`,
	);
});

test("a continuation that hits quota on its fallback continues onto the next account", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "codex-2",
			refresh: "codex-2-refresh",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "codex-4",
			refresh: "codex-4-refresh",
			accountId: "codex-4",
		},
		anthropic: { type: "oauth", access: "anthropic-live", refresh: "anthropic-refresh" },
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { autoDiscover: false },
		omitContinueAgent: true,
	});
	await finishError(t, "openai-codex-account-2", "gpt-5.5", "429 rate limit");
	assert.equal(t.ctx.model.provider, "openai-codex-account-4");
	assert.equal(t.rec.sent.length, 1, "the first failover must continue the task");

	await t.fire("before_agent_start", {});
	await t.fire("agent_start", {});
	await finishError(t, "openai-codex-account-4", "gpt-5.5", "429 rate limit");

	assert.equal(t.ctx.model.provider, "anthropic");
	assert.equal(
		t.rec.sent.length,
		2,
		"stale continuation state must not suppress the next failover continuation",
	);
});

test("a second account failure in the same agent chain is not hidden by the previous switch", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "dead-2",
			refresh: "refresh-2",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "dead-4",
			refresh: "refresh-4",
			accountId: "codex-4",
		},
		anthropic: { type: "oauth", access: "live-a", refresh: "refresh-a" },
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: {
			autoContinue: false,
			autoDiscover: false,
			fallbacks: [
				"openai-codex-account-2",
				"openai-codex-account-4",
				"anthropic",
			],
		},
	});
	const error =
		"Your authentication token has been invalidated. Please try signing in again.";
	await t.fire("message_end", {
		message: assistantError("openai-codex-account-2", "gpt-5.5", error),
	});
	await t.fire("message_end", {
		message: assistantError("openai-codex-account-4", "gpt-5.5", error),
	});
	assert.deepEqual(t.rec.setModels, [
		"openai-codex-account-4/gpt-5.5",
		"anthropic/claude-opus-5",
	]);
	assert.ok(t.readState().invalidatedByProvider?.["openai-codex-account-2"]);
	assert.ok(t.readState().invalidatedByProvider?.["openai-codex-account-4"]);
});

test("rotated (refreshed) tokens 401ing past the threshold invalidate a refreshable account", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoContinue: false },
	});
	// MAX_CONSECUTIVE_AUTH_FAILURES is 8 in v1.9.0+. Each attempt rotates the access token
	// (simulating Pi refreshing and the NEW token still failing) — distinct refreshed tokens
	// advance the kill counter. Below the threshold the account must stay alive.
	for (let attempt = 0; attempt < 7; attempt++) {
		writeFileSync(
			AUTH,
			JSON.stringify({
				anthropic: {
					type: "oauth",
					access: `a-tok-${attempt}`,
					refresh: "a-ref-1",
				},
			}),
		);
		t.setCurrent("anthropic", "claude-opus-4-8");
		await t.fire("agent_start");
		await finishError(
			t,
			"anthropic",
			"claude-opus-4-8",
			"401 authentication_error",
		);
	}
	assert.ok(
		!t.readState().invalidatedByProvider?.anthropic,
		"seven rotated-token 401s must NOT invalidate (threshold is 8)",
	);
	// One more rotated-token failure crosses the threshold → invalidate.
	writeFileSync(
		AUTH,
		JSON.stringify({
			anthropic: {
				type: "oauth",
				access: `a-tok-7`,
				refresh: "a-ref-1",
			},
		}),
	);
	t.setCurrent("anthropic", "claude-opus-4-8");
	await t.fire("agent_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"401 authentication_error",
	);
	assert.ok(t.readState().invalidatedByProvider?.anthropic);
});

test("repeated 401s on the SAME unrefreshed token never permanently invalidate", async () => {
	// Reproduces the alias-refresh bug class: the access token never changes between 401s because the
	// refresh isn't reaching the wire. The account must stay recoverable, not be killed-until-relogin.
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoContinue: false },
	});
	for (let attempt = 0; attempt < 5; attempt++) {
		t.setCurrent("anthropic", "claude-opus-4-8");
		await t.fire("agent_start");
		await finishError(
			t,
			"anthropic",
			"claude-opus-4-8",
			"401 authentication_error",
		);
	}
	assert.ok(
		!t.readState().invalidatedByProvider?.anthropic,
		"a static unrefreshed token must not be mistaken for a revoked account",
	);
});

test("a successful response resets the 401 streak", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoContinue: false },
	});
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"401 authentication_error",
	);
	t.setCurrent("anthropic", "claude-opus-4-8");
	await t.fire("after_provider_response", { status: 200, headers: {} });
	for (let attempt = 0; attempt < 2; attempt++) {
		t.setCurrent("anthropic", "claude-opus-4-8");
		await t.fire("agent_start");
		await finishError(
			t,
			"anthropic",
			"claude-opus-4-8",
			"401 authentication_error",
		);
	}
	assert.ok(!t.readState().invalidatedByProvider?.anthropic);
});

test("a non-limit error does not trigger failover", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"context window exceeded",
	);
	assert.equal(t.rec.setModels.length, 0);
	assert.equal(t.rec.sent.length, 0);
});

test("the per-task auto-continue cap survives the extension's own follow-up", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { maxAutoContinuesPerPrompt: 1 },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.rec.continueCalls.length, 1);
	assert.equal(t.rec.sent.length, 0);

	await finishError(
		t,
		"openai-codex-account-2",
		"claude-opus-4-8",
		"429 rate limit",
	);
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"the second failure must stop instead of creating another resume",
	);
	assert.equal(
		t.rec.setModels.length,
		1,
		"the cap must prevent another automatic account switch",
	);
});

test("dead authorization with no fallback does not leave fake pending work", async () => {
	const t = setup({
		accounts: { anthropic: { type: "api_key", key: "dead-key" } },
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "401 invalid api key");
	assert.ok(t.readState().invalidatedByProvider?.anthropic);
	assert.ok(!t.readState().pendingFrom);
});

test("manual next can override cooldowns without arming an automatic continuation", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.command("next");
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);
	await t.fire("agent_end", { messages: [] });
	assert.equal(
		t.rec.sent.length,
		0,
		"manual account selection must not enqueue extension work",
	);
});

test("manual next cancels the old automatic resume chain before it rotates", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: {
			anthropic: 60 * 60 * 1000,
			"openai-codex-account-2": 60 * 60 * 1000,
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 usage limit");
	assert.ok(t.readState().pendingFrom, "precondition: the failed turn armed a wake");

	await t.command("next");
	assert.equal(
		t.readState().pendingFrom,
		undefined,
		"the user's new route owns the session; the old wake must not survive",
	);
	await t.fire("session_shutdown");
});

test("a fresh user message is never swallowed into a private cooldown queue", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: {
			anthropic: 60 * 60 * 1000,
			"openai-codex-account-2": 60 * 60 * 1000,
		},
	});

	const result = await t.input("keep this visible in the transcript");
	assert.deepEqual(
		result,
		{ action: "continue" },
		"Pi must receive the original input so the user's text remains visible and recoverable",
	);
	assert.equal(t.rec.sent.length, 0, "the extension must not clone the prompt into its own queue");
	assert.ok(
		t.rec.notifies.some((message) => /no account is ready|keeps? your message/i.test(message)),
		"the user must be told why the current request may fail over",
	);
});

test("slash commands bypass the cooldown input queue", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { anthropic: 60 * 60 * 1000 },
	});
	const result = await t.input("/login");
	assert.deepEqual(result, { action: "continue" });
	assert.ok(
		!t.rec.notifies.some((message) => message.includes("held in memory")),
	);
	assert.equal(t.rec.sent.length, 0);
});

test("the host reserving input preparation is not an active run: print mode retains its original prompt", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, idle: false });
	// Pi reserves the prompt before input hooks. Its run signal does not exist yet.
	t.ctx.signal = undefined;
	assert.deepEqual(await t.input("print this answer"), { action: "continue" });
	assert.deepEqual(t.rec.sent, [], "print exits before a detached replacement can finish");
});

test("a user prompt arriving during an automatic turn is queued as a follow-up instead of racing the active run", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
	});
	const result = await t.input("new owner intent");
	assert.deepEqual(result, { action: "handled" });
	assert.deepEqual(t.rec.sent, [
		{ prompt: "new owner intent", options: { deliverAs: "followUp" } },
	]);
});

// ---------------------------------------------------------------------------
// User control and session-bound automatic resume
// ---------------------------------------------------------------------------

test("Esc abort stops the chain and clears pending resume", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	const message = assistantError(
		"anthropic",
		"claude-opus-4-8",
		"429 rate limit",
	);
	await t.fire("message_end", { message });
	assert.ok(t.readState().pendingFrom && t.readState().pendingReason);
	await t.fire("agent_end", {
		messages: [{ role: "assistant", stopReason: "aborted" }],
	});
	assert.equal(t.rec.sent.length, 0);
	assert.ok(!t.readState().pendingFrom);
	await new Promise((resolve) => setTimeout(resolve, 1100));
	assert.equal(
		t.rec.sent.length,
		0,
		"cancelled timer must not resurrect the task",
	);
});

test("a stopped or replaced Goal vetoes recovery even across an awaited model switch", async () => {
	for (const next of [null, { id: "old", status: "paused" }, { id: "new", status: "active" }]) {
		let goal: any = { id: "old", status: "active" };
		const t = setup({
			current: { provider: "anthropic", id: "claude-opus-4-8" },
			setModelBlocks: async () => { goal = next; },
		});
		t.ctx.sessionManager = { getBranch: () => [{ type: "custom", customType: "goal-state", data: { goal } }] };
		try {
			await t.fire("agent_start");
			await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
			assert.equal(goal, next, "the switch crossed the control change");
			assert.equal(t.rec.continueCalls.length, 0);
			assert.equal(t.rec.sent.length, 0);
			assert.equal(t.readState().pendingFrom, undefined);
		} finally { await t.fire("session_shutdown"); }
	}
});

test("only a pending recovery in the same session defers an independent automatic turn", async () => {
	const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { childProxy: false } });
	t.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "recovering" };
	const deferred = (sessionId: string) => {
		let count = 0;
		t.pi.events.emit("pi:automatic-turn-check:v1", { sessionId, defer() { count++; } });
		return count;
	};
	try {
		await t.fire("session_start");
		assert.equal(deferred("recovering"), 0);
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
		assert.ok(t.readState().pendingFrom);
		assert.equal(deferred("other"), 0);
		assert.equal(deferred("recovering"), 1);
		await t.command("stop");
		assert.equal(deferred("recovering"), 0);
	} finally { await t.fire("session_shutdown"); }
	assert.equal(deferred("recovering"), 0);
});

test("a Goal blocked after injection retires the watchdog before it can abort unrelated work", async (context) => {
	const goal = { id: "original", status: "active" };
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, omitContinueAgent: true,
		config: { childProxy: false, stuckWatchdogMs: 1000 } });
	t.ctx.sessionManager = { getBranch: () => [{ type: "custom", customType: "goal-state", data: { goal } }] };
	try {
		await t.fire("agent_start");
		context.mock.timers.enable({ apis: ["setTimeout"] });
		await finishError(t, "anthropic", "claude-opus-4-8", "Provided authentication token is expired. Please try signing in again.");
		assert.equal(t.rec.sent.length, 1);
		goal.status = "blocked";
		await t.fire("agent_settled", { aborted: true });
		context.mock.timers.tick(1000);
		assert.equal(t.rec.aborts, 0);
		assert.equal(t.readState().pendingFrom, undefined);
	} finally { await t.fire("session_shutdown"); }
});

test("a historical paused Goal does not suppress ordinary new work", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	t.ctx.sessionManager = { getBranch: () => [{ type: "custom", customType: "goal-state", data: { goal: { id: "old", status: "paused" } } }] };
	try {
		await t.fire("agent_start");
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
		assert.equal(t.rec.continueCalls.length, 1);
	} finally { await t.fire("session_shutdown"); }
});

test("all-limited work resumes in the same live session after cooldown", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { cooldownMs: 1000, probeCooldownMs: 1000 },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.rec.sent.length, 0, "nothing is available immediately");
	assert.ok(t.readState().pendingFrom && t.readState().pendingReason);
	await new Promise((resolve) => setTimeout(resolve, 1200));
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"the task resumes once the account cooldown expires",
	);
	assert.ok(!t.readState().pendingFrom);
});

test("quota recovery is independent from immediate auto-continue", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: false,
			resumeAfterAllAccountsRecover: true,
			cooldownMs: 1000,
			probeCooldownMs: 1000,
		},
		omitContinueAgent: true,
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.ok(t.readState().pendingFrom, "the separate quota-recovery option must arm the wait");
	await wait(1200);
	assert.equal(t.rec.sent.length, 1, "the recovered task must resume without ordinary autoContinue");
	assert.equal(t.readState().pendingFrom, undefined);
});

test("quota recovery can be disabled without disabling immediate auto-continue", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: true,
			resumeAfterAllAccountsRecover: false,
			cooldownMs: 1000,
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.readState().pendingFrom, undefined, "the explicit all-limited opt-out must not park work");
	await wait(1100);
	assert.equal(t.rec.continueCalls.length, 0);
});

test("reloading config cancels an owned quota wake when the option is turned off", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			resumeAfterAllAccountsRecover: true,
			cooldownMs: 60_000,
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.ok(t.readState().pendingFrom);
	const raw = JSON.parse(readFileSync(CONFIG, "utf8"));
	writeFileSync(CONFIG, JSON.stringify({ ...raw, resumeAfterAllAccountsRecover: false }));
	await t.command("reload");
	assert.equal(t.readState().pendingFrom, undefined);
	await t.fire("session_shutdown");
});

test("all-limited recovery polls provider availability even when the footer is hidden", async () => {
	const originalFetch = globalThis.fetch;
	let probes = 0;
	globalThis.fetch = (async () => {
		probes++;
		return new Response(JSON.stringify({
			plan_type: "plus",
			rate_limit: {
				allowed: true,
				limit_reached: false,
				primary_window: {
					used_percent: 20,
					limit_window_seconds: 18_000,
					reset_at: Math.floor(Date.now() / 1000) + 3600,
				},
			},
		}), { status: 200 });
	}) as typeof fetch;
	const t = setup({
		accounts: {
			"openai-codex": {
				type: "oauth",
				access: "quota-recovery-secret",
				refresh: "quota-recovery-refresh",
				accountId: "quota-recovery-workspace",
			},
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: {
			showUsage: false,
			resumeAfterAllAccountsRecover: true,
			cooldownMs: 60_000,
			maxRecheckIntervalMs: 1000,
			pendingPollMs: 25,
		},
	});
	try {
		await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
		assert.ok(t.readState().pendingFrom, "a long estimated cooldown must leave a live wake");
		assert.equal(t.rec.continueCalls.length, 0, "allowed metadata cannot skip the real refusal's backoff");
		await wait(1250);
		assert.ok(probes > 0, "quota recovery must probe independently of footer visibility");
		assert.equal(t.rec.continueCalls.length, 1, "after the bounded retry fence expires, allowed metadata permits one recheck");
	} finally {
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
	}
});

test("session shutdown cancels pending work permanently", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { cooldownMs: 1000 },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("session_shutdown", { reason: "quit" });
	await new Promise((resolve) => setTimeout(resolve, 1100));
	assert.equal(t.rec.sent.length, 0);
	assert.ok(!t.readState().pendingFrom);
});

test("a cooled account stays skipped after its OAuth access token refreshes", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a-tok", refresh: "a-ref" },
		"openai-codex-account-2": {
			type: "oauth",
			access: codexAccessToken("workspace-2", "membership-2", "old"),
			refresh: "c-ref",
			accountId: "workspace-2",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.fire("session_start");
	t.rec.setModels.length = 0;
	// Pi rotates the OAuth access token in place — same workspace membership, new token.
	writeFileSync(
		AUTH,
		JSON.stringify({
			...accounts,
			"openai-codex-account-2": {
				type: "oauth",
				access: codexAccessToken("workspace-2", "membership-2", "new"),
				refresh: "c-ref",
				accountId: "workspace-2",
			},
		}),
	);
	await t.command("rediscover");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.deepEqual(
		t.rec.setModels,
		[],
		"a routine token refresh must not wipe a still-active rate-limit cooldown",
	);
	assert.ok(
		t.readState().pendingFrom && t.readState().pendingReason,
		"both accounts cooling → pending resume armed",
	);
});

test("re-login as another user in the same Codex workspace clears the old user's cooldown", async () => {
	const provider = "openai-codex-account-2";
	const workspace = "shared-team-workspace";
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a-tok", refresh: "a-ref" },
		[provider]: {
			type: "oauth",
			access: codexAccessToken(workspace, "membership-alice"),
			refresh: "alice-r",
			accountId: workspace,
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { [provider]: 60 * 60 * 1000 },
		config: { autoContinue: false },
	});
	await t.fire("session_start");

	writeFileSync(
		AUTH,
		JSON.stringify({
			...accounts,
			[provider]: {
				type: "oauth",
				access: codexAccessToken(workspace, "membership-bob"),
				refresh: "bob-r",
				accountId: workspace,
			},
		}),
	);
	await t.command("rediscover");

	assert.ok(
		!t.readState().exhaustedUntilByProvider?.[provider],
		"a different workspace membership must not inherit the previous user's cooldown",
	);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.rec.setModels[0], `${provider}/gpt-5.5`);
});

test("manual next cycles through every account instead of ping-ponging between two", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"anthropic-account-2": { type: "oauth", access: "a2", refresh: "a2r" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "d",
			refresh: "dr",
			accountId: "d",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		// All cooling, codex soonest — exactly the shape from the real failure logs.
		seedCooldownsMsFromNow: {
			anthropic: 4 * 60 * 60 * 1000,
			"anthropic-account-2": 3 * 60 * 60 * 1000,
			"openai-codex-account-2": 4 * 60 * 60 * 1000,
			"openai-codex-account-4": 2 * 60 * 60 * 1000,
		},
	});
	await t.fire("session_start");
	const providers: string[] = [];
	for (let i = 0; i < 4; i++) {
		await t.command("next");
		providers.push(t.ctx.model.provider);
	}
	assert.ok(
		providers.some((p) => p.startsWith("anthropic")),
		`next must reach an anthropic slot; visited=${providers.join(",")}`,
	);
	assert.ok(
		new Set(providers).size >= 3,
		`next must visit >=3 distinct accounts; visited=${providers.join(",")}`,
	);
});

test("high reasoning is the baseline and is restored across every provider rotation", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "anthropic", refresh: "anthropic-refresh" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "codex",
				refresh: "codex-refresh",
				accountId: "codex-account",
			},
			alibaba: { type: "api_key", key: "qwen-key" },
			ollama: { type: "api_key", key: "ollama-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});

	await t.fire("session_start");
	await t.fire("agent_start");
	for (let i = 0; i < 4; i++) await t.command("next");

	assert.deepEqual(
		new Set(t.rec.setModels.map((model) => model.split("/")[0])),
		new Set(["openai-codex-account-2", "alibaba", "ollama", "anthropic"]),
	);
	assert.ok(
		t.rec.thinkingLevels.length >= 5,
		`high must be applied at turn start and after every switch: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
	assert.ok(
		t.rec.thinkingLevels.every((level) => level === "high"),
		`no provider may escalate reasoning above high by default: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
});

// ---------------------------------------------------------------------------
// v1.14.2: the session owns the thinking level; the extension only preserves it
// ---------------------------------------------------------------------------

const THINKING_ACCOUNTS: Account = {
	anthropic: {
		type: "oauth",
		access: "anthropic",
		refresh: "anthropic-refresh",
	},
	"openai-codex-account-2": {
		type: "oauth",
		access: "codex",
		refresh: "codex-refresh",
		accountId: "codex-account",
	},
};

test("a per-agent thinking level (--thinking low) is never clobbered to the global default", async () => {
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "low", // this delegated agent is configured for low thinking
	});

	await t.fire("session_start");
	await t.fire("agent_start");

	assert.equal(
		t.thinkingLevel(),
		"low",
		"agent_start must not raise a session configured for low thinking",
	);
	assert.ok(
		!t.rec.thinkingLevels.includes("high"),
		`the global default must never be forced onto the session: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);

	// ...and it stays low across a failover switch too.
	await t.command("next");
	assert.equal(t.thinkingLevel(), "low");
	assert.ok(t.rec.thinkingLevels.every((level) => level === "low"));
});

test("a weaker fallback model's clamp never ratchets the thinking level down", async () => {
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "high",
		// The codex account's models top out at medium — Pi clamps high down to medium there.
		thinkingCaps: { "openai-codex-account-2": "medium" },
	});

	await t.fire("session_start");
	await t.fire("agent_start");
	assert.equal(t.thinkingLevel(), "high");

	await t.command("next"); // → codex, where high is clamped to medium
	assert.equal(t.thinkingLevel(), "medium", "the host clamp is expected here");

	// The next turn starts on the clamped account. The clamp is the MODEL's cap, not the user's
	// choice: it must not become the new intent.
	await t.fire("agent_start");
	await t.command("next"); // → back to a provider that supports high
	assert.equal(
		t.thinkingLevel(),
		"high",
		`thinking must return to the user's level once a capable model is back: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
	assert.ok(
		!t.rec.thinkingLevels.includes("medium"),
		`the extension must never ASK for the clamped level: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
});

test("a mid-session /thinking change is honoured on the next turn and across failover", async () => {
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "high",
	});

	await t.fire("session_start");
	await t.fire("agent_start");
	assert.equal(t.thinkingLevel(), "high");

	t.userSetsThinking("low"); // user runs /thinking low between turns
	await t.fire("agent_start");
	assert.equal(
		t.thinkingLevel(),
		"low",
		`an explicit user choice must win over the previous level: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);

	await t.command("next");
	assert.equal(
		t.thinkingLevel(),
		"low",
		"failover restores the user's CURRENT level, not the one from the first turn",
	);
});

test("an explicit reasoningLevel in config still forces that level on every turn", async () => {
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "low",
		config: { reasoningLevel: "high" }, // opt-in override
	});

	await t.fire("session_start");
	await t.fire("agent_start");

	assert.equal(
		t.thinkingLevel(),
		"high",
		"an explicitly configured level is an override and must be applied",
	);
});

test("manual next reaches an account blocked only by stale usage while free providers remain", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "codex-access",
				refresh: "codex-refresh",
				accountId: "codex-account",
			},
			alibaba: { type: "api_key", key: "qwen-key" },
			ollama: { type: "api_key", key: "ollama-key" },
		},
		current: { provider: "alibaba", id: "qwen3.7-max" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now - 7 * 24 * 60 * 60 * 1000,
					primary: {
						usedPercent: 100,
						resetAt: now + 30 * 24 * 60 * 60 * 1000,
					},
				},
			},
			lastSwitches: [],
		},
	});

	await t.fire("session_start");
	await t.command("next");
	await t.command("next");
	assert.deepEqual(t.rec.setModels.slice(-2), [
		"ollama/glm-5.2:cloud",
		"openai-codex-account-2/gpt-5.5",
	]);
});

test("manual next never downgrades to a weaker model of the same account (no mini flap)", async () => {
	// Real report: on gpt-5.4 with gpt-5.5 momentarily unavailable, repeated /multi-account next
	// flapped gpt-5.4 ↔ gpt-5.4-mini. HARD RULE: failover switches the ACCOUNT, never demotes the
	// model. With only one account whose flagship is unavailable, next must NOT drop to a weaker
	// model — it holds the current model and reports that there is nothing better to move to.
	const now = Date.now();
	const t = setup({
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.4" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			// The flagship gpt-5.5 is individually unavailable for a while; only weaker models
			// (gpt-5.4-mini, spark) are "free" — exactly the trap that produced the flap.
			exhaustedUntilByModel: {
				"openai-codex-account-2/gpt-5.5": now + 2 * 60 * 60 * 1000,
			},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	for (let i = 0; i < 5; i++) await t.command("next");
	assert.ok(
		t.rec.setModels.every((m) => !/mini|spark/.test(m)),
		`next must never select a weaker model; setModels=${t.rec.setModels.join(",")}`,
	);
	assert.equal(
		t.ctx.model.id,
		"gpt-5.4",
		"the model must stay put rather than be auto-downgraded",
	);
});

test("manual next keeps every account selectable and always at its flagship model", async () => {
	// Real report: after pressing /multi-account next enough times, only openai stayed in the
	// queue. Cause: manual next cooled the account it left for 5 min, so after one lap every
	// account was "cooling" and the rotation collapsed. Manual rotation is a user override, not a
	// rate-limit event, so it must NOT record a cooldown — every account stays selectable.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"anthropic-account-2": { type: "oauth", access: "a2", refresh: "a2r" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "b",
				refresh: "br",
				accountId: "b",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
	});
	await t.fire("session_start");
	const seen: string[] = [];
	for (let i = 0; i < 6; i++) {
		await t.command("next");
		seen.push(`${t.ctx.model.provider}/${t.ctx.model.id}`);
	}
	const live = Object.entries(
		t.readState().exhaustedUntilByProvider ?? {},
	).filter(([, until]) => (until as number) > Date.now());
	assert.equal(
		live.length,
		0,
		`manual next must not cool the account it leaves; live cooldowns=${JSON.stringify(live)}`,
	);
	assert.ok(
		new Set(seen.map((s) => s.split("/")[0])).size >= 3,
		`next must keep cycling through every account; visited=${seen.join(",")}`,
	);
	assert.ok(
		seen.every((s) => s.endsWith("/gpt-5.5") || s.endsWith("/claude-opus-5")),
		`every account must be offered at its flagship model; visited=${seen.join(",")}`,
	);
});

test("resume fires on whichever account recovers first, not rotation order", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
	};
	// codex-2 (rotation slot 1) recovers FIRST; anthropic is the failed model, cooled long.
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 1000 },
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.ok(
		t.readState().pendingFrom && t.readState().pendingReason,
		"pending must be armed",
	);
	await wait(1400);
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"work resumes when codex-2 recovers first",
	);
	assert.equal(t.rec.sent.length, 0);
	assert.equal(
		t.rec.setModels.at(-1),
		"openai-codex-account-2/gpt-5.5",
		"resume on the first-recovered account",
	);
});

test("a long forecast is rechecked after refusal backoff, never immediately from quota metadata", async () => {
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 150, maxRecheckIntervalMs: 1000 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			// A fresh empty usage window is metadata, not proof that an inference refusal recovered.
			usageByProvider: {
				anthropic: {
					provider: "anthropic",
					family: "anthropic",
					fetchedAt: now,
					primary: { usedPercent: 0, resetAt: now - 1000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	// 429 with no reset hint → recorded cooldown defaults to a long (6h) estimate.
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	try {
		assert.equal(t.rec.continueCalls.length, 0, "an actual refusal outranks this quota forecast during backoff");
		assert.equal(t.rec.sent.length, 0);
		// Do not wait the six-hour forecast, but do not hot-loop on a percentage either.
		await wait(1250);
		assert.equal(t.rec.continueCalls.length, 1, "permit exactly one same-route recheck after bounded backoff");
	} finally { await t.fire("session_shutdown"); }
});

test("a session limit the usage window can't see is not hot-retried every second", async () => {
	// Real report: an account 429'd "usage limit has been reached", but its usage-% window still
	// showed headroom (session/rate limits aren't in that window). The code trusted usage, reported
	// the account "free now", scheduled a ~1s retry, got 429 again, and looped — while the displayed
	// cooldown said hours. After the SECOND limit error the usage reading must be distrusted so the
	// account is benched (a real future recovery), not hot-retried.
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			// Usage claims the account is free (primary window at 50%, reset far away) even though the
			// API keeps rejecting it — the exact "usage lies about a session limit" shape.
			usageByProvider: {
				anthropic: {
					provider: "anthropic",
					family: "anthropic",
					fetchedAt: now,
					primary: { usedPercent: 50, resetAt: now + 5 * 60 * 60 * 1000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "usage limit has been reached");
	await finishError(t, "anthropic", "claude-opus-4-8", "usage limit has been reached");
	// Let several poll cycles elapse. The lying "usage says free" must no longer wipe the recorded
	// cooldown, so the account stays benched with a real FUTURE recovery instead of being cleared and
	// hot-retried. (Old code deleted the cooldown via applyUsageToCooldown → state was empty.)
	await wait(260);
	const until = t.readState().exhaustedUntilByProvider?.anthropic;
	assert.ok(
		typeof until === "number" && until > Date.now() + 60_000,
		`a repeatedly session-limited account must stay benched with a real cooldown, got ${JSON.stringify(until)}`,
	);
	// And the paused session must wait for that real recovery, never announce a ~seconds retry.
	assert.ok(
		t.rec.notifies.some((m) => /retry automatically in ~\d+[hm]\b/.test(m)) &&
			!t.rec.notifies.some((m) => /retry automatically in ~\d+s\b/.test(m)),
		`must schedule the retry for the real recovery, not ~seconds; notifies=${t.rec.notifies.join(" | ")}`,
	);
});

// ---------------------------------------------------------------------------
// Bogus far-future cooldowns must never evict a live account for weeks (v1.13.7)
// Regression: a maxed long/rolling limit window (or a mis-parsed reset) recorded a
// weeks-away cooldown; the account was skipped forever because cooling-down accounts
// are never re-probed. openai-codex-account-2 was locked until Aug 3 in the wild.
// ---------------------------------------------------------------------------

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

test("a persisted far-future cooldown is clamped to the live ceiling on load", async () => {
	const now = Date.now();
	const provider = "openai-codex-account-2";
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			// 30 days away — the exact class of value seen in the wild (until 2026-08-03).
			exhaustedUntilByProvider: { [provider]: now + 30 * 24 * 60 * 60 * 1000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	// Force a persist of the clamped map via a normal failover cycle.
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	const until = t.readState().exhaustedUntilByProvider?.[provider];
	assert.ok(until, "the cooldown is clamped, not deleted");
	assert.ok(
		until <= now + SIX_HOURS_MS + 60_000,
		`far-future cooldown must be clamped to <= 6h, got ${(until - now) / 3600000}h`,
	);
});

test("a 429 whose error body carries a weeks-away resets_at is capped at the ceiling", async () => {
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	// resets_at is unix SECONDS; 30 days out. Taken literally this evicts the account for a month.
	const resetsAt = Math.floor(now / 1000) + 30 * 24 * 60 * 60;
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		`429 rate limit {"resets_at": ${resetsAt}}`,
	);
	const until = t.readState().exhaustedUntilByProvider?.anthropic;
	assert.ok(until, "a cooldown is recorded");
	assert.ok(
		until <= now + SIX_HOURS_MS + 60_000,
		`live cooldown must be capped at 6h, got ${(until - now) / 3600000}h`,
	);
});

// ---------------------------------------------------------------------------
// Anthropic OAuth request shaping
// ---------------------------------------------------------------------------

test("issue120: Anthropic request metadata and system instructions belong to the native client", () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	const payload = {
		model: "claude-opus-4-8",
		stream: true,
		messages: [{ role: "user", content: "hello world this is a test message" }],
		system: [
			{
				type: "text",
				text: "You are Claude Code, Anthropic's official CLI for working.",
			},
		],
	};
	for (const supplied of [false, true]) {
		const input = structuredClone(payload);
		if (supplied) input.system.unshift({ type: "text", text: "x-anthropic-billing-header: opaque-host-owned-fixture" });
		const original = structuredClone(input);
		assert.deepEqual(t.beforeReq(input) ?? input, original);
		assert.deepEqual(input, original, "no in-place impersonation or prompt edits");
	}
});

test("public streams preserve native Anthropic metadata and normalize only Qwen roles", async () => {
	const t = setup({ accounts: {
		anthropic: { type: "oauth", access: "sk-ant-oat01-fixture", refresh: "fixture" },
		"anthropic-account-2": { type: "oauth", access: "sk-ant-oat01-fixture-two", refresh: "fixture-two" },
		qwen: { type: "api_key", key: "fixture" },
		"qwen-account-2": { type: "api_key", key: "fixture-two" },
	}, config: { qwenProvider: "qwen", includeQwen: true } });
	for (const provider of ["anthropic", "anthropic-account-2", "qwen", "qwen-account-2"]) {
		const anthropic = provider.startsWith("anthropic");
		let body: any, callerPayload: any;
		const stream = t.providerConfigs.get(provider).streamSimple({ provider,
			api: anthropic ? "anthropic-messages" : "openai-completions",
			id: anthropic ? "claude-sonnet-4-6" : "qwen-max", baseUrl: "https://fixture.invalid/v1",
			reasoning: true, input: ["text"], contextWindow: 10000, maxTokens: 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: { supportsDeveloperRole: true },
		}, usesModernAgentContext(PI_HOST_VERSION)
			? { messages: [{ role: "system", content: "fixture instructions", timestamp: 0 }, { role: "user", content: "fixture task", timestamp: 1 }] }
			: { systemPrompt: "fixture instructions", messages: [{ role: "user", content: "fixture task", timestamp: 0 }] }, {
			apiKey: anthropic ? "sk-ant-oat01-fixture" : "fixture", maxRetries: 0,
			onPayload: async (payload: any) => {
				callerPayload = JSON.parse(JSON.stringify({ ...payload, callerMarker: true }));
				return structuredClone(callerPayload);
			},
			fetch: async (_url: any, init: any) => {
				body = JSON.parse(init.body);
				return new Response(JSON.stringify({ error: { message: "fixture finished" } }), { status: 400 });
			},
		});
		await stream.result();
		assert.ok(body, `${provider} must reach the native request boundary`);
		assert.equal(body.callerMarker, true);
		if (anthropic) {
			// The native SDK lifts its beta field into HTTP headers after onPayload.
			assert.deepEqual(body.system,callerPayload.system,'no extension billing block or system rewrite');
			assert.deepEqual(body.messages,callerPayload.messages,'no extension message rewrite');
		} else {
			assert.ok(body.messages.some((m: any) => m.role === "system"));
			assert.ok(body.messages.every((m: any) => m.role !== "developer"));
		}
		// Rejection is intentional; this is a payload canary, with no live provider call.
		assert.equal((await stream.result()).stopReason, "error");
	}
});

test("non-OAuth Anthropic payload is unchanged", () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	const payload = {
		model: "claude-opus-4-8",
		stream: true,
		messages: [{ role: "user", content: "hi" }],
		system: [{ type: "text", text: "Normal system prompt." }],
	};
	assert.deepEqual(t.beforeReq(payload), payload);
});

// ---------------------------------------------------------------------------
// OAuth refresh merge — the base provider and aliases must share this logic so a
// refreshed access token is never silently dropped (which 401s an account to death).
// ---------------------------------------------------------------------------

test("a refresh replaces the stale access token (not just the refresh token)", () => {
	const merged = mergeRefreshedCredentials(
		{ type: "oauth", access: "STALE", refresh: "OLD-R", expires: 1 },
		{ access: "FRESH", refresh: "NEW-R", expires: 2 },
	);
	assert.equal(
		merged.access,
		"FRESH",
		"the refreshed access token must win — dropping it 401s forever",
	);
	assert.equal(merged.refresh, "NEW-R");
	assert.equal(merged.expires, 2);
});

test("a refresh keeps the old refresh token when the provider mints no new one", () => {
	const merged = mergeRefreshedCredentials(
		{ type: "oauth", access: "STALE", refresh: "KEEP-ME" },
		{ access: "FRESH", refresh: "   " },
	);
	assert.equal(merged.access, "FRESH");
	assert.equal(
		merged.refresh,
		"KEEP-ME",
		"a blank refresh from the provider must not wipe the working one",
	);
});

// ---------------------------------------------------------------------------
// v1.9.0 regressions:
//  - invalidated accounts no longer carry a 365-day cooldown entry
//  - /multi-account revive restores an account to rotation
//  - api_key providers (Ollama, Alibaba) survive a transient 401 without being
//    killed for a year (only terminal auth patterns invalidate immediately)
//  - Ollama/Alibaba alias slots (ollama-account-2, alibaba-account-2) are
//    discovered and join the rotation just like OAuth alias slots.
// ---------------------------------------------------------------------------

test("invalidation no longer writes a 365-day cooldown entry", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoContinue: false },
	});
	// Force a terminal invalidation: "invalid api key" matches TERMINAL_AUTH_ERROR_PATTERNS.
	await finishError(t, "anthropic", "claude-opus-4-8", "invalid api key");
	assert.ok(t.readState().invalidatedByProvider?.anthropic);
	// The cooldown map must NOT contain an ~365-day entry for the invalidated account.
	const until = t.readState().exhaustedUntilByProvider?.anthropic;
	assert.ok(
		until === undefined,
		`invalidation must not pollute cooldowns (found ${until})`,
	);
});

test("revive reports a no-op without promising account availability", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	for (const target of ["not-configured", "all"]) {
		await t.command(`revive ${target}`);
		assert.match(t.rec.notifies.at(-1) ?? "", /nothing to revive/i);
		assert.doesNotMatch(t.rec.notifies.at(-1) ?? "", /back in rotation/i);
	}
});

test("revive distinguishes a cleared cooldown from a deferred state write", async () => {
	const t = setup({ current: EXTERNAL_CLAUDE_MODEL, seedCooldownsMsFromNow: { "claude-code": 60_000, sibling: 60_000 } });
	await t.command("revive claude-code");
	assert.match(t.rec.notifies.at(-1) ?? "", /cleared.*cooldown/i);
	assert.equal(t.readState().exhaustedUntilByProvider?.["claude-code"], undefined);
	const release = createRequire(import.meta.url)("proper-lockfile").lockSync(STATE, { realpath: false });
	try { await t.command("revive sibling"); } finally { release(); }
	assert.match(t.rec.notifies.at(-1) ?? "", /could not confirm/i);
	assert.ok(t.readState().exhaustedUntilByProvider?.sibling);
});

test("/multi-account revive restores an invalidated account to rotation", async () => {
	const accounts = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "live-2",
			refresh: "refresh-2",
			accountId: "codex-2",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: false,
			autoDiscover: true,
			fallbacks: ["anthropic", "openai-codex-account-2"],
		},
	});
	// Kill anthropic with a terminal pattern.
	await finishError(t, "anthropic", "claude-opus-4-8", "invalid api key");
	assert.ok(t.readState().invalidatedByProvider?.anthropic);
	// Revive it.
	await t.command("revive anthropic");
	assert.match(t.rec.notifies.at(-1) ?? "", /cleared 1 invalidation/i);
	assert.doesNotMatch(t.rec.notifies.at(-1) ?? "", /back in rotation/i);
	assert.ok(
		!t.readState().invalidatedByProvider?.anthropic,
		"revive must clear the invalidation",
	);
});

test("an api_key provider's bare 401 is transient, not a year-long kill", async () => {
	const accounts = {
		ollama: { type: "api_key", key: "ollama-key" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "ollama", id: "glm-5.2:cloud" },
		config: {
			autoContinue: false,
			autoDiscover: true,
			fallbacks: ["ollama", "anthropic"],
		},
	});
	// A transient 401 (not "invalid api key", just "401 unauthorized") must NOT
	// immediately invalidate an api_key slot.
	await finishError(t, "ollama", "glm-5.2:cloud", "401 unauthorized");
	assert.ok(
		!t.readState().invalidatedByProvider?.ollama,
		"a bare 401 on an api_key provider must not kill it for a year",
	);
	// It SHOULD be on a short transient cooldown so selection skips it briefly.
	const until = t.readState().exhaustedUntilByProvider?.ollama ?? 0;
	assert.ok(
		until > Date.now() && until - Date.now() <= 120_000,
		`api_key transient cooldown should be brief (sub-2min), got ${until - Date.now()}ms`,
	);
});

test("Ollama alias slots (ollama-account-2) join the rotation", async () => {
	const accounts = {
		ollama: { type: "api_key", key: "k1" },
		"ollama-account-2": { type: "api_key", key: "k2" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoDiscover: true,
			fallbacks: ["anthropic", "ollama", "ollama-account-2"],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	// The startup notify reports "<N> account(s) in rotation" — with ollama +
	// ollama-account-2 + anthropic all authed, N must be 3.
	const startup = t.rec.notifies.find((m) =>
		m.includes("account(s) in rotation"),
	);
	assert.ok(startup, "session_start must report rotation size");
	assert.ok(
		/3 account\(s\) in rotation/.test(startup),
		`expected 3 accounts in rotation, got: ${startup}`,
	);
	// And a real failover lands on an ollama-family provider.
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const switchedToOllama = t.rec.setModels.some(
		(m) => m.startsWith("ollama") || m.startsWith("ollama-account-"),
	);
	assert.ok(
		switchedToOllama,
		"a 429 on anthropic must fail over to an ollama-family slot",
	);
});

test("Alibaba/Qwen alias slots (alibaba-account-2) join the rotation", async () => {
	const accounts = {
		alibaba: { type: "api_key", key: "k1" },
		"alibaba-account-2": { type: "api_key", key: "k2" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoDiscover: true,
			fallbacks: ["anthropic", "alibaba", "alibaba-account-2"],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	const startup = t.rec.notifies.find((m) =>
		m.includes("account(s) in rotation"),
	);
	assert.ok(startup, "session_start must report rotation size");
	assert.ok(
		/3 account\(s\) in rotation/.test(startup),
		`expected 3 accounts in rotation, got: ${startup}`,
	);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const switchedToQwen = t.rec.setModels.some(
		(m) => m.startsWith("alibaba") || m.startsWith("alibaba-account-"),
	);
	assert.ok(
		switchedToQwen,
		"a 429 on anthropic must fail over to an alibaba/qwen-family slot",
	);
});

test("issue123: Kimi aliases adopt the delayed host catalog and its metadata on startup and reload", async () => {
	const base = 'kimi-coding', alias = 'kimi-coding-account-2';
	const t = setup({ accounts: { [base]: { type: 'oauth', access: 'fixture-a', refresh: 'fixture-r' }, [alias]: { type: 'oauth', access: 'fixture-b', refresh: 'fixture-s' } }, current: {provider:base, id:'k3.1-pro'}, config:{onlyActive:false,childProxy:false} });
	const all = t.ctx.modelRegistry.getAll.bind(t.ctx.modelRegistry);
	let max = 8192, ready = false;
	t.ctx.modelRegistry.refresh = async () => { ready = true; };
	t.ctx.modelRegistry.getAll = () => [...all().filter((m:any)=>m.provider!==base), ...(ready ? [{provider:base,id:'k3.1-pro',name:'Kimi Pro',api:'anthropic-messages',baseUrl:'https://do-not-inherit.invalid',headers:{ Authorization:'fixture-do-not-copy' },maxTokens:max,contextWindow:256000,input:['text'],reasoning:true}] : [])];
	try {
		await t.fire('session_start');
		const current = () => t.providerConfigs.get(alias).models.find((m:any)=>m.id==='k3.1-pro');
		assert.ok(current(), 'startup must hydrate the existing alias after the offline registry refresh');
		assert.equal(current().name,'Kimi Pro'); assert.equal(current().maxTokens,8192);
		assert.equal(current().baseUrl,'https://api.kimi.com/coding'); assert.equal(current().headers,undefined);
		max=16384; await t.command('reload'); assert.equal(current().maxTokens,16384,'same ID, changed limits');
		await t.command('next'); assert.equal(t.ctx.model.provider,alias); assert.equal(t.ctx.model.id,'k3.1-pro');
	} finally { await t.fire('session_shutdown'); }
});

test("issue123: automatic model recovery retains the exact Kimi Pro on the authorized sibling", async () => {
	const base='kimi-coding',alias='kimi-coding-account-2',id='k3.1-pro';
	const t=setup({accounts:{[base]:{type:'api_key',key:'fixture-a'},[alias]:{type:'api_key',key:'fixture-b'}},hostModelsByProvider:{[base]:['k3',id]},current:{provider:base,id},config:{onlyActive:false,childProxy:false,preferLatestModel:false,autoContinue:false}});
	try {
		await t.fire('session_start');
		await finishError(t,base,id,'404 model_not_found: the requested model is unavailable on this route');
		assert.equal(t.ctx.model.provider,alias); assert.equal(t.ctx.model.id,id);
	} finally {await t.fire('session_shutdown');}
});

test("Kimi alias slots (kimi-coding-account-2) join the rotation", async () => {
	const accounts = {
		"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
		"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoDiscover: true,
			fallbacks: ["anthropic", "kimi-coding", "kimi-coding-account-2"],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	const startup = t.rec.notifies.find((m) =>
		m.includes("account(s) in rotation"),
	);
	assert.ok(startup, "session_start must report rotation size");
	assert.ok(
		/3 account\(s\) in rotation/.test(startup),
		`expected 3 accounts in rotation, got: ${startup}`,
	);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const switchedToKimi = t.rec.setModels.some((m) => m.startsWith("kimi-coding"));
	assert.ok(
		switchedToKimi,
		`a 429 on anthropic must fail over to a Kimi slot, got: ${t.rec.setModels.join(", ")}`,
	);
});

test("a Kimi subscription slot is registered so /login can offer it", async () => {
	// The whole point of `add kimi`: the NEXT free slot must exist as a real provider
	// before the user runs /login, or the picker has nothing to select.
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	const slot = t.providerConfigs.get("kimi-coding-account-2");
	assert.ok(slot, "the spare Kimi slot must be registered as a provider");
	assert.equal(slot.baseUrl, "https://api.kimi.com/coding");
	assert.equal(slot.api, "anthropic-messages");
	assert.ok(
		slot.models.some((model: any) => model.id === "k3"),
		"the slot must carry Kimi's own catalog, not an empty model list",
	);
	assert.equal(
		slot.oauth.isSubscription,
		true,
		"it must present as a subscription login, not an API key",
	);
	assert.equal(
		typeof slot.oauth.login,
		"function",
		"/login needs a real login flow on the slot",
	);
	assert.equal(
		slot.oauth.getApiKey({ type: "oauth", access: "tok", refresh: "r" }),
		"tok",
		"requests must authenticate with THIS slot's access token",
	);
	// A stream observer must never override the base catalog, endpoint or auth.
	const base = t.providerConfigs.get('kimi-coding');
	assert.equal(base?.models,undefined);
	assert.equal(base?.baseUrl,undefined);
	assert.equal(base?.oauth,undefined);
	assert.equal(base?.apiKey,undefined);
});

test("native session model ignores shared preferences on startup, prompts and shutdown", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "low",
		seedState: { lastUserModel: { provider: "openai-codex", id: "gpt-5.6-sol" }, lastUserThinkingLevel: "max" },
	});
	t.ctx.sessionManager = { getBranch: () => [] };
	try {
		await t.fire("session_start");
		await t.fire("agent_start");
		assert.equal(t.ctx.model.provider, "anthropic");
		assert.equal(t.thinkingLevel(), "low", "another pane cannot supply thinking intent");
		await t.fire("input", { text: "continue", source: "interactive" });
		assert.equal(t.ctx.model.provider, "anthropic");
		assert.deepEqual(t.rec.setModels, []);
	} finally { await t.fire("session_shutdown"); }
	assert.equal(JSON.parse(readFileSync(STATE, "utf8")).lastUserModel.provider, "openai-codex",
		"session shutdown must not publish a pane's live model as a shared default");
});

test("in-process child activations are passive and root reload reacquires ownership", async () => {
	const root = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	root.ctx.sessionManager = { getBranch: () => [] };
	await root.fire("session_start");
	const child = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		seedState: { lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" } } });
	child.ctx.sessionManager = { getBranch: () => [] };
	try {
		await child.fire("session_start");
		assert.equal(child.ctx.model.provider, "openai-codex");
		await finishError(child, "openai-codex", "gpt-5.6-sol", "429 rate_limit_error");
		assert.deepEqual(child.rec.setModels, [], "parent runner alone owns child fallback");
		assert.equal(child.rec.continueCalls.length, 0);
	} finally { await child.fire("session_shutdown"); await root.fire("session_shutdown"); }
	const reloaded = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	reloaded.ctx.sessionManager = { getBranch: () => [] };
	try {
		await reloaded.fire("session_start", { reason: "reload" });
		await finishError(reloaded, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
		assert.ok(reloaded.rec.setModels.length > 0, "reload cannot permanently disable root failover");
	} finally { await reloaded.fire("session_shutdown"); }
});

test("pi-web hosted sibling sessions each activate: the in-process lease does not demote them", async () => {
	// pi-web's session daemon (PI_WEB_SESSION=1) hosts many independent root sessions in one
	// process. The terminal-Pi lease heuristic would demote every session but the first to
	// subagent-child-passive, silently disabling failover in all of them.
	const first = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, piWebHost: true });
	first.ctx.sessionManager = { getBranch: () => [] };
	await first.fire("session_start");
	const second = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		piWebHost: true,
		seedState: { lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" } } });
	second.ctx.sessionManager = { getBranch: () => [] };
	try {
		await second.fire("session_start");
		await finishError(second, "openai-codex", "gpt-5.6-sol", "429 rate_limit_error");
		assert.ok(second.rec.setModels.length > 0,
			"a pi-web sibling session is a root session: it must own its failover");
	} finally { await second.fire("session_shutdown"); await first.fire("session_shutdown"); }
});

test("PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS lets any multi-session host opt in", async () => {
	// Enso and other in-process SDK hosts are not pi-web: they opt in with the host-neutral
	// switch instead of borrowing pi-web's marker (which other extensions also read).
	const first = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, independentRoots: true });
	first.ctx.sessionManager = { getBranch: () => [] };
	await first.fire("session_start");
	const second = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		independentRoots: true,
		seedState: { lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" } } });
	second.ctx.sessionManager = { getBranch: () => [] };
	try {
		await second.fire("session_start");
		await finishError(second, "openai-codex", "gpt-5.6-sol", "429 rate_limit_error");
		assert.ok(second.rec.setModels.length > 0,
			"an independent-roots host session must own its failover");
	} finally { await second.fire("session_shutdown"); await first.fire("session_shutdown"); }
});

test("shared proxy survives either independent-root shutdown order", async () => {
	for (const firstToClose of [true, false]) {
		rmSync(MODELS, { force: true });
		const accounts: Account = {
			"openai-codex": { type: "oauth", access: "base-fixture", refresh: "base-refresh", accountId: "base" },
			"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
		};
		const first = setup({ accounts, piWebHost: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
			config: { autoContinue: false, preferLatestModel: false } });
		first.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "web-root-a" };
		await first.fire("session_start");
		const publishedRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		const second = setup({ reuseSlotProxyPort: true, accounts: {
			...JSON.parse(readFileSync(AUTH, "utf8")),
			"openai-codex-account-3": { type: "oauth", access: "third-fixture", refresh: "third-refresh", accountId: "third" },
		},
			piWebHost: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
			config: { autoContinue: false, preferLatestModel: false } });
		second.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "web-root-b" };
		let firstClosed = false;
		let secondClosed = false;
		try {
			await second.fire("session_start");
			const extraRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-3"].baseUrl;
			assert.equal(new URL(extraRoute).port, new URL(publishedRoute).port);
			await (firstToClose ? first : second).fire("session_shutdown");
			if (firstToClose) firstClosed = true;
			else secondClosed = true;
			assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key",
				"a live sibling must keep OAuth behind the child-facing placeholder");
			assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl, publishedRoute);
			assert.equal((await callProxy(publishedRoute, "/codex/responses", {})).status, 401,
				"the canonical listener must still reject unauthenticated children");
			assert.equal((await callProxy(extraRoute, "/codex/responses", {})).status, 401,
				`a slot introduced by the sibling must remain routable when ${firstToClose ? "first" : "second"} exits first`);
			const thirdSlot = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-3"];
			const realFetch = globalThis.fetch;
			try {
				globalThis.fetch = (async (_input: any, init: any) => {
					assert.equal(init.headers.authorization, "Bearer third-fixture",
						"the surviving root must still retrieve the sibling's credential from the sidecar");
					return new Response("{}", { status: 200 });
				}) as typeof fetch;
				assert.equal((await callProxy(extraRoute, "/codex/responses", {
					authorization: `Bearer ${thirdSlot.apiKey}`,
				})).status, 200);
			} finally { globalThis.fetch = realFetch; }
			await (firstToClose ? second : first).fire("session_shutdown");
			if (firstToClose) secondClosed = true;
			else firstClosed = true;
			assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth",
				"only the final root restores the child-facing auth file");
			assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers?.["openai-codex-account-2"], undefined);
			await assert.rejects(callProxy(publishedRoute, "/codex/responses", {}),
				(error: any) => error?.code === "ECONNREFUSED" || error?.code === "ECONNRESET",
				"the final root must close the canonical listener");
		} finally {
			if (!secondClosed) await second.fire("session_shutdown");
			if (!firstClosed) await first.fire("session_shutdown");
			rmSync(MODELS, { force: true });
		}
	}
});

for (const foreignOwner of [false, true])
test(`same-session replacement clears only the superseded root's pending marker (foreign=${foreignOwner})`, async () => {
	const original = setup({ accounts: ONE_ACCOUNT, piWebHost: true,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { childProxy: false, cooldownMs: 60000, probeCooldownMs: 60000 } });
	original.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "pending-reload" };
	await original.fire("session_start");
	await finishError(original, "anthropic", "claude-opus-4-8", "429 rate limit");
	const parked = original.readState();
	assert.ok(parked.pendingOwner && parked.pendingFrom, "precondition: original owns pending work");
	if (foreignOwner) {
		parked.pendingOwner = "another-live-root";
		writeFileSync(STATE, JSON.stringify(parked));
	}
	const replacement = setup({ accounts: ONE_ACCOUNT, reuseSlotProxyPort: true, piWebHost: true, seedState: parked,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { childProxy: false, cooldownMs: 60000, probeCooldownMs: 60000 } });
	replacement.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "pending-reload" };
	try {
		await replacement.fire("session_start");
		assert.equal(replacement.readState().pendingOwner, foreignOwner ? "another-live-root" : undefined,
			"remove an owned zombie but never another live root's marker");
		assert.equal(replacement.rec.continueCalls.length, 0, "replacement must not revive a previous instance's work");
		assert.equal(original.rec.continueCalls.length, 0);
	} finally {
		await original.fire("session_shutdown");
		await replacement.fire("session_shutdown");
	}
});

test("two interactive roots keep quota continuation owned by the original live session", async () => {
	const config = { childProxy: false, cooldownMs: 1000, probeCooldownMs: 1000 };
	const first = setup({ accounts: ONE_ACCOUNT, piWebHost: true,
		current: { provider: "anthropic", id: "claude-opus-4-8" }, config });
	first.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "quota-owner-a" };
	await first.fire("session_start");
	await finishError(first, "anthropic", "claude-opus-4-8", "429 rate limit");
	const parked = first.readState();
	assert.ok(parked.pendingOwner);
	const second = setup({ accounts: ONE_ACCOUNT, reuseSlotProxyPort: true, piWebHost: true, seedState: parked,
		current: { provider: "anthropic", id: "claude-opus-4-8" }, config });
	second.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "quota-owner-b" };
	try {
		await second.fire("session_start");
		assert.equal(second.readState().pendingOwner, parked.pendingOwner);
		await wait(1250);
		assert.equal(first.rec.continueCalls.length, 1, "only the session that parked the task resumes it");
		assert.equal(second.rec.continueCalls.length, 0);
		assert.equal(second.rec.sent.length, 0);
	} finally {
		await first.fire("session_shutdown");
		await second.fire("session_shutdown");
	}
});

test("same-session rehydrate takes over failover without releasing shared proxy", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex": { type: "oauth", access: "base-fixture", refresh: "base-refresh", accountId: "base" },
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const original = setup({ accounts, piWebHost: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		hostCodexModels: ["gpt-5.6-sol"], config: { autoContinue: false, preferLatestModel: false } });
	original.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "restored-session" };
	await original.fire("session_start");
	const publishedRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
	const replacement = setup({ reuseSlotProxyPort: true, accounts: JSON.parse(readFileSync(AUTH, "utf8")),
		piWebHost: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		hostCodexModels: ["gpt-5.6-sol"], config: { autoContinue: false, preferLatestModel: false } });
	replacement.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "restored-session" };
	let originalClosed = false;
	try {
		await replacement.fire("session_start");
		await finishError(replacement, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.ok(replacement.rec.setModels.includes("openai-codex-account-2/gpt-5.6-sol"));
		await finishError(original, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.deepEqual(original.rec.setModels, [], "superseded instance must not switch the same session again");
		await original.fire("session_shutdown");
		originalClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		assert.equal((await callProxy(publishedRoute, "/codex/responses", {})).status, 401);
	} finally {
		if (!originalClosed) await original.fire("session_shutdown");
		await replacement.fire("session_shutdown");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth");
		rmSync(MODELS, { force: true });
	}
});

test("terminal Pi rehydrates the same session without admitting a different child", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex": { type: "oauth", access: "base-fixture", refresh: "base-refresh", accountId: "base" },
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const makeSession = (sessionId: string, reuseSlotProxyPort = false) => {
		const t = setup({ accounts: reuseSlotProxyPort ? JSON.parse(readFileSync(AUTH, "utf8")) : accounts,
			reuseSlotProxyPort, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
			hostCodexModels: ["gpt-5.6-sol"], config: { autoContinue: false, preferLatestModel: false } });
		t.ctx.sessionManager = { getBranch: () => [], getSessionId: () => sessionId };
		return t;
	};
	const first = makeSession("terminal-session");
	await first.fire("session_start");
	const publishedRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
	const resumed = makeSession("terminal-session", true);
	let firstClosed = false;
	let different: ReturnType<typeof setup> | undefined;
	try {
		await resumed.fire("session_start");
		await finishError(resumed, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.ok(resumed.rec.setModels.includes("openai-codex-account-2/gpt-5.6-sol"));
		await finishError(first, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.deepEqual(first.rec.setModels, []);
		await first.fire("session_shutdown");
		firstClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		assert.equal((await callProxy(publishedRoute, "/codex/responses", {})).status, 401);
		different = makeSession("different-child", true);
		await different.fire("session_start");
		await finishError(different, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.deepEqual(different.rec.setModels, [], "a distinct in-process terminal child stays passive");
	} finally {
		if (different) await different.fire("session_shutdown");
		if (!firstClosed) await first.fire("session_shutdown");
		await resumed.fire("session_shutdown");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth");
		rmSync(MODELS, { force: true });
	}
});

test("overlapping independent-root startup and shutdown retains the canonical proxy", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const first = setup({ accounts, piWebHost: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	first.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "overlap-first" };
	const firstStart = first.fire("session_start");
	const second = setup({ reuseSlotProxyPort: true, accounts: JSON.parse(readFileSync(AUTH, "utf8")),
		piWebHost: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	second.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "overlap-second" };
	let firstClosed = false;
	try {
		const secondStart = second.fire("session_start");
		await first.fire("session_shutdown");
		firstClosed = true;
		await Promise.all([firstStart, secondStart]);
		const route = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
		assert.equal(new URL(route).port, String(currentSlotProxyPort()));
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		assert.equal((await callProxy(route, "/codex/responses", {})).status, 401);
	} finally {
		if (!firstClosed) await first.fire("session_shutdown");
		await second.fire("session_shutdown");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth");
		rmSync(MODELS, { force: true });
	}
});

test("a proxy-disabled sibling cannot expose or unpublish another root's placeholders", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const owner = setup({ accounts, piWebHost: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	owner.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "proxy-owner" };
	await owner.fire("session_start");
	const route = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
	const disabled = setup({ reuseSlotProxyPort: true, accounts: JSON.parse(readFileSync(AUTH, "utf8")),
		piWebHost: true, config: { childProxy: false }, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	disabled.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "proxy-disabled-sibling" };
	let disabledClosed = false;
	try {
		await disabled.fire("session_start");
		assert.equal(disabled.providerConfigs.get("openai-codex-account-2")?.baseUrl, route,
			"the sibling must not send a published placeholder to public ChatGPT");
		await disabled.fire("session_shutdown");
		disabledClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl, route);
		assert.equal((await callProxy(route, "/codex/responses", {})).status, 401);
	} finally {
		if (!disabledClosed) await disabled.fire("session_shutdown");
		await owner.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("a preloaded proxy-disabled sibling repairs a public alias after another root shadows it", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const owner = setup({ accounts, piWebHost: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	owner.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "late-owner" };
	const disabled = setup({ reuseSlotProxyPort: true, accounts, piWebHost: true,
		config: { childProxy: false }, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	disabled.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "preloaded-disabled" };
	assert.equal(disabled.providerConfigs.get("openai-codex-account-2")?.baseUrl, "https://chatgpt.com/backend-api",
		"before publication, a proxy-disabled root can register the real OAuth route");
	let ownerClosed = false;
	let disabledClosed = false;
	try {
		await owner.fire("session_start");
		const route = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
		await disabled.fire("session_start");
		assert.equal(disabled.providerConfigs.get("openai-codex-account-2")?.baseUrl, route,
			"startup must re-register the alias rather than send a new placeholder to ChatGPT");
		await disabled.fire("session_shutdown");
		disabledClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		await owner.fire("session_shutdown");
		ownerClosed = true;
	} finally {
		if (!disabledClosed) await disabled.fire("session_shutdown");
		if (!ownerClosed) await owner.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("an already-running proxy-disabled root switches its alias before a sibling publishes placeholders", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const enabled = setup({ accounts, piWebHost: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	enabled.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "later-publisher" };
	const disabled = setup({ reuseSlotProxyPort: true, accounts, piWebHost: true,
		config: { childProxy: false }, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	disabled.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "already-running-disabled" };
	await disabled.fire("session_start");
	assert.equal(disabled.providerConfigs.get("openai-codex-account-2")?.baseUrl, "https://chatgpt.com/backend-api");
	let enabledClosed = false;
	try {
		await enabled.fire("session_start");
		const route = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
		assert.equal(disabled.providerConfigs.get("openai-codex-account-2")?.baseUrl, route,
			"the public alias must be retired before any child-facing placeholder is published");
		await enabled.fire("session_shutdown");
		enabledClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key",
			"the still-running disabled root must keep the canonical route alive");
		assert.equal((await callProxy(route, "/codex/responses", {})).status, 401);
	} finally {
		if (!enabledClosed) await enabled.fire("session_shutdown");
		await disabled.fire("session_shutdown");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth");
		rmSync(MODELS, { force: true });
	}
});

test("unusable slots never restore hidden OAuth before the last root exits", async () => {
	rmSync(MODELS, { force: true });
	const slot = "openai-codex-account-2";
	const first = setup({ piWebHost: true, accounts: {
		[slot]: { type: "oauth", access: "expired-fixture", refresh: "fixture-refresh", accountId: "second" },
	}, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	first.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "expired-first" };
	await first.fire("session_start");
	const sidecar = JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"));
	writeFileSync(PROXY_OAUTH_SIDECAR, JSON.stringify({
		...sidecar, [slot]: { ...sidecar[slot], refresh: undefined, expires: 1 },
	}));
	const second = setup({ reuseSlotProxyPort: true, piWebHost: true,
		accounts: JSON.parse(readFileSync(AUTH, "utf8")),
		current: { provider: "anthropic", id: "claude-opus-4-8" } });
	second.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "expired-second" };
	let firstClosed = false;
	try {
		await second.fire("session_start");
		await first.fire("session_shutdown");
		firstClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slot].type, "api_key",
			"a still-active root may not expose unusable real OAuth in child-facing auth");
	} finally {
		if (!firstClosed) await first.fire("session_shutdown");
		await second.fire("session_shutdown");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slot].type, "oauth");
		rmSync(MODELS, { force: true });
	}
});

test("a pi-subagents child process stays passive even under pi-web", async () => {
	// The runner process inherits PI_WEB_SESSION=1 from the daemon AND sets PI_SUBAGENT_CHILD=1;
	// the child marker must win over the pi-web lease exemption.
	const child = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		subagentChild: true, piWebHost: true,
		seedState: { lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" } } });
	child.ctx.sessionManager = { getBranch: () => [] };
	try {
		await child.fire("session_start");
		await finishError(child, "openai-codex", "gpt-5.6-sol", "429 rate_limit_error");
		assert.deepEqual(child.rec.setModels, [], "parent runner alone owns child fallback");
		assert.equal(child.rec.continueCalls.length, 0);
	} finally { await child.fire("session_shutdown"); }
});

test("explicit child marker cannot join independent host's proxy membership", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex": { type: "oauth", access: "base-fixture", refresh: "base-refresh", accountId: "base" },
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const root = setup({ accounts, independentRoots: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { autoContinue: false, preferLatestModel: false } });
	root.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "sdk-root" };
	await root.fire("session_start");
	const publishedRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
	const child = setup({ reuseSlotProxyPort: true, accounts: JSON.parse(readFileSync(AUTH, "utf8")),
		independentRoots: true, subagentChild: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { autoContinue: false, preferLatestModel: false } });
	child.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "sdk-child" };
	let rootClosed = false;
	try {
		await child.fire("session_start");
		await finishError(child, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.deepEqual(child.rec.setModels, [], "PI_SUBAGENT_CHILD takes precedence over the independent-root opt-in");
		await root.fire("session_shutdown");
		rootClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth",
			"a passive child cannot keep the parent's publication alive");
		assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers?.["openai-codex-account-2"], undefined);
		await assert.rejects(callProxy(publishedRoute, "/codex/responses", {}),
			(error: any) => error?.code === "ECONNREFUSED" || error?.code === "ECONNRESET");
	} finally {
		await child.fire("session_shutdown");
		if (!rootClosed) await root.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("manual model selection adopts host per-model thinking defaults in auto mode", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, thinkingLevel: "low" });
	await t.fire("session_start");
	await t.fire("agent_start");
	t.ctx.model = { provider: "openai-codex", id: "gpt-5.6-sol" };
	t.userSetsThinking("high");
	await t.fire("thinking_level_select", { level: "high", previousLevel: "low" });
	await t.fire("model_select", { model: t.ctx.model, source: "set" });
	await t.fire("agent_start");
	assert.equal(t.thinkingLevel(), "high");
	await t.fire("session_shutdown");
});

test("fresh terminal Pi inherits the latest successful model across project sessions", async () => {
	const latest = { provider: "openai-codex-account-8", id: "gpt-6-sol", at: Date.now() - 1000 };
	const t = setup({
		independentRoots: true,
		accounts: {
			openai: { type: "api_key", key: "fixture-only" },
			"openai-codex-account-8": { type: "oauth", access: "codex", refresh: "refresh", accountId: "codex-8" },
		},
		current: { provider: "openai", id: "gpt-5.5" },
		hostModelsByProvider: { "openai-codex-account-8": ["gpt-6-sol"] },
		settings: { defaultProvider: "kimi-coding-account-2", defaultModel: "k3" },
		seedState: { stateVersion: 5, lastSuccessfulModel: latest },
		config: { followLastSuccessfulModel: true, includeCursor: false, childProxy: false, autoDiscoverModels: false, fallbacks: ["openai-codex-account-8"] },
	});
	t.ctx.cwd = AGENT_DIR;
	t.ctx.mode = "tui";
	// Real Pi creates these bootstrap entries before emitting session_start.
	t.ctx.sessionManager = { getHeader: () => ({ timestamp: new Date().toISOString() }), getBranch: () => [
		{ type: "model_change", provider: "openai", modelId: "gpt-5.5" },
		{ type: "thinking_level_change", thinkingLevel: "high" },
	] };
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, { provider: latest.provider, id: latest.id });
	const answer = { role: "assistant", provider: latest.provider, model: latest.id, stopReason: "stop" };
	await t.fire("agent_end", { messages: [answer] });
	assert.equal(t.readState().lastSuccessfulModel.id, "gpt-6-sol");
	const settings = JSON.parse(readFileSync(SETTINGS, "utf8"));
	assert.equal(settings.defaultProvider, latest.provider);
	assert.equal(settings.defaultModel, latest.id);
});

test("resumed terminal Pi preserves its own selected model over global recency", async () => {
	const t = setup({
		independentRoots: true,
		accounts: { anthropic: { type: "oauth", access: "a", refresh: "r" } },
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: { stateVersion: 5, lastSuccessfulModel: { provider: "openai-codex-account-8", id: "gpt-6-sol", at: Date.now() } },
		config: { followLastSuccessfulModel: true, includeCursor: false, childProxy: false },
	});
	t.ctx.mode = "tui";
	t.ctx.sessionManager = { getBranch: () => [
		{ type: "model_change", provider: "anthropic", modelId: "claude-opus-4-8" },
		{ type: "message", message: { role: "user" } },
	] };
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, { provider: "anthropic", id: "claude-opus-4-8" });
});

test("a resumed empty session retains its own model, not the cross-project recency", async () => {
	const t = setup({
		independentRoots: true,
		accounts: { anthropic: { type: "oauth", access: "a", refresh: "r" } },
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: { stateVersion: 5, lastSuccessfulModel: { provider: "openai-codex-account-8", id: "gpt-6-sol", at: Date.now() } },
		config: { followLastSuccessfulModel: true, includeCursor: false, childProxy: false },
	});
	t.ctx.mode = "tui";
	t.ctx.sessionManager = { getHeader: () => ({ timestamp: new Date(Date.now() - 60_000).toISOString() }), getBranch: () => [
		{ type: "model_change", provider: "anthropic", modelId: "claude-opus-4-8" },
	] };
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, { provider: "anthropic", id: "claude-opus-4-8" });
});

test("global last-successful startup policy is off unless explicitly enabled", async () => {
	const t = setup({
		independentRoots: true,
		accounts: { openai: { type: "api_key", key: "fixture-only" } },
		current: { provider: "openai", id: "gpt-5.5" },
		settings: { defaultProvider: "openai", defaultModel: "gpt-5.5" },
		seedState: { stateVersion: 5, lastSuccessfulModel: { provider: "anthropic", id: "claude-opus-4-8", at: Date.now() } },
		config: { includeCursor: false, childProxy: false },
	});
	t.ctx.mode = "tui";
	t.ctx.sessionManager = { getHeader: () => ({ timestamp: new Date().toISOString() }), getBranch: () => [] };
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, { provider: "openai", id: "gpt-5.5" });
	await t.fire("agent_end", { messages: [{ role: "assistant", provider: "openai", model: "gpt-5.5", stopReason: "stop" }] });
	assert.equal(t.readState().lastSuccessfulModel.provider, "anthropic");
	assert.equal(JSON.parse(readFileSync(SETTINGS, "utf8")).defaultProvider, "openai");
});

test("explicit CLI model wins over opt-in global last-successful startup preference", async () => {
	const t = setup({
		independentRoots: true,
		accounts: { openai: { type: "api_key", key: "fixture-only" } },
		current: { provider: "openai", id: "gpt-5.5" },
		cliArgs: ["--model", "openai/gpt-5.5"],
		settings: { defaultProvider: "kimi-coding-account-2", defaultModel: "k3" },
		seedState: { stateVersion: 5, lastSuccessfulModel: { provider: "anthropic", id: "claude-opus-4-8", at: Date.now() } },
		config: { followLastSuccessfulModel: true, includeCursor: false, childProxy: false },
	});
	t.ctx.mode = "tui";
	t.ctx.sessionManager = { getHeader: () => ({ timestamp: new Date().toISOString() }), getBranch: () => [] };
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, { provider: "openai", id: "gpt-5.5" });
	assert.notDeepEqual(await t.input("explicit route"), { action: "handled" });
});

test("unavailable subscription preference blocks accidental direct OpenAI API fallback", async () => {
	const t = setup({
		independentRoots: true,
		accounts: { openai: { type: "api_key", key: "fixture-only" } },
		current: { provider: "openai", id: "gpt-5.5" },
		settings: { defaultProvider: "kimi-coding-account-2", defaultModel: "k3" },
		seedState: { stateVersion: 5, lastSuccessfulModel: { provider: "openai-codex-account-8", id: "gpt-6-sol", at: Date.now() } },
		config: { followLastSuccessfulModel: true, includeCursor: false, childProxy: false, fallbacks: ["openai-codex-account-8"] },
	});
	t.ctx.mode = "tui";
	t.ctx.sessionManager = { getBranch: () => [] };
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, { provider: "openai", id: "gpt-5.5" });
	assert.deepEqual(await t.input("do not bill direct OpenAI"), { action: "handled" });
	assert.equal(t.rec.sent.length, 0);
});

test("session_start restores lastUserModel after Pi falls back to anthropic/claude-opus-4-8", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			cursor: { type: "oauth", access: "c", refresh: "cr" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "high",
		modelSetThinkingLevel: "low",
		config: { includeCursor: true, fallbacks: ["anthropic", "cursor"] },
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "cursor", id: "cursor-grok-4.6" },
			lastUserThinkingLevel: "high",
			lastModelByFamily: { cursor: "cursor-grok-4.6" },
			exhaustedUntilByProvider: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(
		t.ctx.model,
		{ provider: "cursor", id: "cursor-grok-4.6" },
		`startup must put the session back on the last live model, not Pi's anthropic default; setModels=${t.rec.setModels.join(",")}`,
	);
	assert.equal(t.thinkingLevel(), "high");
	uninstallCursorProvider();
});

test("explicit CLI model wins over remembered startup state and is not remembered on shutdown", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		thinkingLevel: "high",
		config: { enabled: false },
		cliArgs: ["--model", "openai-codex-account-2/gpt-5.5"],
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
			lastUserThinkingLevel: "low",
			lastModelByFamily: { anthropic: "claude-opus-4-8" },
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, {
		provider: "openai-codex-account-2",
		id: "gpt-5.5",
	});
	assert.equal(t.thinkingLevel(), "high");
	assert.ok(!t.rec.notifies.some((message) => message.includes("restored")));
	await t.fire("session_shutdown");
	assert.deepEqual(t.readState().lastUserModel, {
		provider: "anthropic",
		id: "claude-opus-4-8",
	});
	assert.equal(t.readState().lastUserThinkingLevel, "low");
});

test("explicit CLI model thinking is catalog-resolved before startup fallback", async (suite) => {
	const provider = "openai-codex";
	const base = "acme:model/v1.2+fast@2026-09-01";
	for (const scenario of [
		{
			name: "a complete real model ID ending in :high wins",
			models: [`${base}:high`],
			currentId: `${base}:high`,
			cliArgs: ["--model", `${provider}/${base}:high`],
			expectedThinking: "low",
		},
		{
			name: "a valid suffix applies when the stripped model resolves",
			models: [base],
			currentId: base,
			cliArgs: ["--model", `${provider}/${base}:high`],
			expectedThinking: "high",
		},
		{
			name: "a valid suffix applies to a recognized-provider custom model",
			models: [base],
			currentId: "future-model",
			cliArgs: ["--model", `${provider}/future-model:high`],
			expectedThinking: "high",
		},
		{
			name: "--provider custom model shorthand follows the same resolution",
			models: [base],
			currentId: "future-model",
			cliArgs: ["--provider", provider, "--model", "future-model:high"],
			expectedThinking: "high",
		},
		{
			name: "an invalid suffix is not a thinking override",
			models: [base],
			currentId: `${base}:turbo`,
			cliArgs: ["--model", `${provider}/${base}:turbo`],
			expectedThinking: "low",
		},
		{
			name: "standalone --thinking takes precedence",
			models: [base],
			currentId: base,
			cliArgs: ["--thinking", "high", "--model", `${provider}/${base}:low`],
			expectedThinking: "high",
		},
		{
			name: "invalid standalone --thinking does not suppress model shorthand",
			models: [base],
			currentId: base,
			cliArgs: ["--thinking", "invalid", "--model", `${provider}/${base}:high`],
			expectedThinking: "high",
		},
	]) {
		await suite.test(scenario.name, async () => {
			const t = setup({
				accounts: {
					[provider]: { type: "api_key" },
					anthropic: { type: "oauth", access: "a", refresh: "ar" },
				},
				hostCodexModels: scenario.models,
				current: { provider, id: scenario.currentId },
				thinkingLevel: "medium",
				modelSetThinkingLevel: "low",
				config: { fallbacks: ["anthropic"] },
				cliArgs: scenario.cliArgs,
			});
			await t.fire("session_start", { reason: "startup" });
			assert.equal(
				t.ctx.model.provider,
				"anthropic",
				"the unavailable launch model must fall back before agent_start",
			);
			assert.equal(t.thinkingLevel(), scenario.expectedThinking);
			await t.fire("session_shutdown");
		});
	}
});

test("explicit CLI thinking wins while ordinary model restoration remains enabled", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "high",
		modelSetThinkingLevel: "low",
		config: { enabled: false },
		cliArgs: ["--thinking", "high"],
		seedState: {
			stateVersion: 5,
			lastUserModel: {
				provider: "openai-codex-account-2",
				id: "gpt-5.5",
			},
			lastUserThinkingLevel: "medium",
			lastModelByFamily: { "openai-codex": "gpt-5.5" },
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, {
		provider: "openai-codex-account-2",
		id: "gpt-5.5",
	});
	assert.equal(t.thinkingLevel(), "high");
	assert.deepEqual(t.rec.thinkingLevels, ["high"]);
	await t.setModel("anthropic", "claude-opus-4-8");
	await t.fire("session_shutdown");
	assert.deepEqual(t.readState().lastUserModel, {
		provider: "anthropic",
		id: "claude-opus-4-8",
	});
	assert.equal(t.readState().lastUserThinkingLevel, "medium");
});

test("internal thinking restores do not become explicit CLI intent", async (suite) => {
	for (const delivery of ["sync", "delayed"] as const) {
		await suite.test(`${delivery} thinking event delivery`, async () => {
			const t = setup({
				accounts: {
					anthropic: { type: "oauth", access: "a", refresh: "ar" },
				},
				current: { provider: "anthropic", id: "claude-opus-4-8" },
				thinkingLevel: "low",
				thinkingLevelSelectDelivery: delivery,
				config: { enabled: false },
				cliArgs: ["--thinking", "high"],
				seedState: {
					stateVersion: 5,
					lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
					lastUserThinkingLevel: "medium",
					lastModelByFamily: { anthropic: "claude-opus-4-8" },
					lastSwitches: [],
				},
			});
			await t.fire("session_start", { reason: "startup" });
			assert.equal(t.thinkingLevel(), "high");
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"medium",
				"the extension's own restore must not persist the one-shot CLI level",
			);

			// For delayed delivery, make the genuine identical low -> high transition arrive first.
			t.userSetsThinking("low");
			await t.fire("thinking_level_select", {
				level: "low",
				previousLevel: "high",
			});
			t.userSetsThinking("high");
			await t.fire("thinking_level_select", {
				level: "high",
				previousLevel: "low",
			});
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"high",
				"the genuine identical choice must be recorded before delayed internal delivery",
			);
			await t.settleThinkingLevelSelects();
			await t.fire("session_shutdown");
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"high",
				"a later genuine identical choice must take ownership of thinking intent",
			);
		});
	}
});

test("native model thinking resets do not become explicit CLI intent", async (suite) => {
	for (const delivery of ["before", "after"] as const) {
		await suite.test(`${delivery} model_select delivery`, async () => {
			const t = setup({
				accounts: {
					anthropic: { type: "oauth", access: "a", refresh: "ar" },
					"openai-codex-account-2": {
						type: "oauth",
						access: "c",
						refresh: "cr",
						accountId: "codex-2",
					},
				},
				current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
				thinkingLevel: "high",
				modelSetThinkingLevel: "low",
				modelThinkingLevelSelectDelivery: delivery,
				config: { enabled: false },
				cliArgs: ["--model", "openai-codex-account-2/gpt-5.5"],
				seedState: {
					stateVersion: 5,
					lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
					lastUserThinkingLevel: "high",
					lastModelByFamily: { anthropic: "claude-opus-4-8" },
					lastSwitches: [],
				},
			});
			await t.fire("session_start", { reason: "startup" });
			await t.setModel("anthropic", "claude-opus-4-8");
			await t.settleThinkingLevelSelects();
			assert.equal(t.thinkingLevel(), "low");
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"high",
				"the model's native reset must not become remembered user intent",
			);

			// Recreate the same high -> low key after its one-shot evidence was consumed.
			t.userSetsThinking("high");
			await t.fire("thinking_level_select", {
				level: "high",
				previousLevel: "low",
			});
			t.userSetsThinking("low");
			await t.fire("thinking_level_select", {
				level: "low",
				previousLevel: "high",
			});
			await t.fire("session_shutdown");
			assert.deepEqual(t.readState().lastUserModel, {
				provider: "anthropic",
				id: "claude-opus-4-8",
			});
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"low",
				"a later genuine identical choice must not be hidden",
			);
		});
	}
});

test("explicit CLI model can be replaced by a genuine thinking selection only", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		thinkingLevel: "high",
		config: { enabled: false },
		cliArgs: ["--model", "openai-codex-account-2/gpt-5.5"],
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
			lastUserThinkingLevel: "low",
			lastModelByFamily: { anthropic: "claude-opus-4-8" },
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	t.userSetsThinking("medium");
	await t.fire("thinking_level_select", {
		level: "medium",
		previousLevel: "high",
	});
	await t.fire("session_shutdown");
	assert.deepEqual(t.readState().lastUserModel, {
		provider: "anthropic",
		id: "claude-opus-4-8",
	});
	assert.equal(t.readState().lastUserThinkingLevel, "medium");
});

test("no-session explicit launch neither restores nor overwrites the global preference", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		thinkingLevel: "high",
		config: { enabled: false },
		cliArgs: [
			"--no-session",
			"--model",
			"openai-codex-account-2/gpt-5.5",
			"--thinking",
			"high",
		],
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
			lastUserThinkingLevel: "low",
			lastModelByFamily: { anthropic: "claude-opus-4-8" },
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, {
		provider: "openai-codex-account-2",
		id: "gpt-5.5",
	});
	await t.fire("session_shutdown");
	assert.deepEqual(t.readState().lastUserModel, {
		provider: "anthropic",
		id: "claude-opus-4-8",
	});
	assert.equal(t.readState().lastUserThinkingLevel, "low");
});

test("explicit CLI preference can be replaced by a genuine user model selection", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		thinkingLevel: "high",
		config: { enabled: false },
		cliArgs: ["--model", "openai-codex-account-2/gpt-5.5"],
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
			lastUserThinkingLevel: "low",
			lastModelByFamily: { anthropic: "claude-opus-4-8" },
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	t.setCurrent("anthropic", "claude-opus-4-8");
	await t.fire("model_select", {
		model: { provider: "anthropic", id: "claude-opus-4-8" },
		previousModel: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		source: "set",
	});
	await t.fire("session_shutdown");
	assert.deepEqual(t.readState().lastUserModel, {
		provider: "anthropic",
		id: "claude-opus-4-8",
	});
});

test("manual rotation commands own the model preference after an explicit CLI launch", async (suite) => {
	for (const command of ["next", "switch anthropic", "best"]) {
		await suite.test(command, async () => {
			const t = setup({
				accounts: {
					anthropic: { type: "oauth", access: "a", refresh: "ar" },
					"openai-codex-account-2": {
						type: "oauth",
						access: "c",
						refresh: "cr",
						accountId: "codex-2",
					},
				},
				current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
				thinkingLevel: "high",
				cliArgs: ["--model", "openai-codex-account-2/gpt-5.5"],
				seedState: {
					stateVersion: 5,
					lastUserModel: { provider: "alibaba", id: "qwen3.7-max" },
					lastUserThinkingLevel: "low",
					lastModelByFamily: { qwen: "qwen3.7-max" },
					lastSwitches: [],
				},
			});
			await t.fire("session_start", { reason: "startup" });
			await t.command(command);
			assert.notEqual(t.ctx.model.provider, "openai-codex-account-2");
			await t.fire("session_shutdown");
			assert.deepEqual(t.readState().lastUserModel, t.ctx.model);
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"low",
				"a manual model choice must not take ownership of thinking",
			);
		});
	}
});

test("manual no-op choices own the model preference after an explicit CLI launch", async (suite) => {
	for (const command of ["best", "switch openai-codex-account-2/gpt-5.5"]) {
		await suite.test(command, async () => {
			const current = { provider: "openai-codex-account-2", id: "gpt-5.5" };
			const t = setup({
				accounts: {
					"openai-codex-account-2": {
						type: "oauth",
						access: "c",
						refresh: "cr",
						accountId: "codex-2",
					},
				},
				current,
				thinkingLevel: "high",
				cliArgs: ["--model", `${current.provider}/${current.id}`],
				seedState: {
					stateVersion: 5,
					lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
					lastUserThinkingLevel: "low",
					lastModelByFamily: { anthropic: "claude-opus-4-8" },
					lastSwitches: [],
				},
			});
			await t.fire("session_start", { reason: "startup" });
			await t.command(command);
			await t.fire("session_shutdown");
			assert.deepEqual(t.readState().lastUserModel, current);
			assert.equal(t.readState().lastUserThinkingLevel, "low");
		});
	}
});

test("pi-subagents child keeps its explicit launch model and delegates fallback to the parent runner", async () => {
	const t = setup({
		accounts: {
			qoder: { type: "api_key", key: "qoder-key" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "codex-token",
				refresh: "codex-refresh",
				accountId: "codex-2",
			},
		},
		current: { provider: "qoder", id: "qfmodel" },
		thinkingLevel: "high",
		subagentChild: true,
		settings: {
			defaultProvider: "openai-codex-account-2",
			defaultModel: "gpt-5.6-sol",
		},
		seedState: {
			stateVersion: 5,
			lastUserModel: {
				provider: "openai-codex-account-2",
				id: "gpt-5.6-sol",
			},
			lastUserThinkingLevel: "medium",
			lastModelByFamily: { "openai-codex": "gpt-5.6-sol" },
			exhaustedUntilByProvider: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
			pendingFrom: "openai-codex-account-2/gpt-5.6-sol",
			pendingReason: "parent session is waiting for quota reset",
			pendingSince: 123,
			pendingOwner: "parent-session-fixture",
		},
	});
	const authBeforeChild = readFileSync(AUTH, "utf8");
	const modelsBeforeChild = existsSync(MODELS)
		? readFileSync(MODELS, "utf8")
		: undefined;

	await t.fire("session_start", { reason: "startup" });
	assert.equal(
		t.readState().pendingFrom,
		"openai-codex-account-2/gpt-5.6-sol",
		"child startup must preserve the parent's persisted pending recovery",
	);
	assert.deepEqual(t.ctx.model, { provider: "qoder", id: "qfmodel" });
	assert.equal(t.thinkingLevel(), "high");
	assert.deepEqual(
		t.rec.setModels,
		[],
		"child startup must not restore the parent process's remembered model",
	);
	assert.equal(
		readFileSync(AUTH, "utf8"),
		authBeforeChild,
		"a delegated child must not replace shared OAuth credentials with proxy placeholders",
	);
	assert.equal(
		existsSync(MODELS) ? readFileSync(MODELS, "utf8") : undefined,
		modelsBeforeChild,
		"a delegated child must not publish its short-lived routes into shared models.json",
	);
	const localCodex = t.providerConfigs.get("openai-codex-account-2");
	assert.match(String(localCodex?.baseUrl), /^http:\/\/127\.0\.0\.1:\d+\//);
	assert.equal(
		(
			await callProxy(localCodex.baseUrl, "/codex/responses", {
				authorization: "Bearer deliberately-wrong",
			})
		).status,
		401,
		"the child still needs a process-local route for the exact provider it was launched on",
	);
	assert.equal(
		t.readState().pendingFrom,
		"openai-codex-account-2/gpt-5.6-sol",
		"serving a child proxy request must preserve the parent's pending recovery",
	);

	await t.fire("before_agent_start");
	assert.equal(
		t.readState().pendingFrom,
		"openai-codex-account-2/gpt-5.6-sol",
		"starting the child turn must not clear the parent's persisted pending recovery",
	);
	await finishError(t, "qoder", "qfmodel", "429 rate limit");
	assert.deepEqual(
		t.rec.setModels,
		[],
		"child errors must surface to pi-subagents instead of starting a competing failover chain",
	);
	assert.equal(t.rec.continueCalls.length, 0);
	assert.equal(t.rec.sent.length, 0);
	await t.fire("model_select", {
		model: { provider: "qoder", id: "qfmodel" },
		source: "set",
	});
	await t.fire("session_shutdown");
	assert.equal(readFileSync(AUTH, "utf8"), authBeforeChild);
	assert.equal(
		existsSync(MODELS) ? readFileSync(MODELS, "utf8") : undefined,
		modelsBeforeChild,
		"child shutdown must not restore or unpublish files it never owned",
	);
	assert.equal(
		t.readState().pendingFrom,
		"openai-codex-account-2/gpt-5.6-sol",
		"a delegated child must not clear the parent process's pending recovery",
	);
	assert.equal(
		t.readState().pendingReason,
		"parent session is waiting for quota reset",
	);
});

test("session_start restores settings.json default when lastUserModel is missing", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			cursor: { type: "oauth", access: "c", refresh: "cr" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { includeCursor: true, fallbacks: ["anthropic", "cursor"] },
		settings: {
			defaultProvider: "cursor",
			defaultModel: "cursor-grok-4.6",
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(
		t.ctx.model,
		{ provider: "cursor", id: "cursor-grok-4.6" },
		`settings.json default must win over Pi's anthropic fallback; setModels=${t.rec.setModels.join(",")}`,
	);
	uninstallCursorProvider();
});

test("startup preflight restores lastUserModel instead of failing over Pi's accidental kimi fallback", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k", refresh: "kr" },
			cursor: { type: "oauth", access: "c", refresh: "cr" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "kimi-coding", id: "k3" },
		config: {
			includeCursor: true,
			fallbacks: ["kimi-coding", "anthropic", "cursor"],
		},
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "cursor", id: "cursor-grok-4.6" },
			lastModelByFamily: { cursor: "cursor-grok-4.6" },
			exhaustedUntilByProvider: { "kimi-coding": Date.now() + 60 * 60 * 1000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(
		t.ctx.model,
		{ provider: "cursor", id: "cursor-grok-4.6" },
		`kimi-on-cooldown must not steal startup; Pi's fallback is not the user's model; setModels=${t.rec.setModels.join(",")}`,
	);
	uninstallCursorProvider();
});

test("a state-version migration still remembers the last live model", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			cursor: { type: "oauth", access: "c", refresh: "cr" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { includeCursor: true, fallbacks: ["anthropic", "cursor"] },
		seedState: {
			stateVersion: 3,
			lastUserModel: { provider: "cursor", id: "cursor-grok-4.6" },
			lastModelByFamily: { cursor: "cursor-grok-4.6" },
			exhaustedUntilByProvider: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(
		t.ctx.model,
		{ provider: "cursor", id: "cursor-grok-4.6" },
		`migrating state must keep lastUserModel; setModels=${t.rec.setModels.join(",")}`,
	);
	uninstallCursorProvider();
});

test("Kimi OAuth and empty spare slots never pollute the static registry", async () => {
	for (const childProxy of [false, true]) {
		for (const accounts of [ONE_ACCOUNT, {
			"kimi-coding": { type: "oauth", access: "fixture-k", refresh: "fixture-r" },
			"kimi-coding-account-2": { type: "oauth", access: "fixture-k2", refresh: "fixture-r2" },
		}] as Account[]) {
			writeFileSync(MODELS, JSON.stringify({ providers: { custom: { modelOverrides: { mine: { contextWindow: 1234 } } } } }));
			const t = setup({ accounts, config: { childProxy } });
			try {
				for (const event of ["session_start", "rediscover", "reload"]) {
					if (event === "session_start") await t.fire(event);
					else await t.command(event);
					const providers = JSON.parse(readFileSync(MODELS, "utf8")).providers;
					assert.deepEqual(Object.keys(providers).filter(id => id.startsWith("kimi-coding")), []);
					assert.equal(providers.custom.modelOverrides.mine.contextWindow, 1234);
					assert.ok(t.providerConfigs.has("kimi-coding-account-2"), "login registration remains available");
				}
			} finally { await t.fire("session_shutdown"); }
		}
	}
});

test("a keyed Kimi slot is published for bare children without publishing its OAuth spare", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "api_key", key: "fixture-kimi-base" },
			"kimi-coding-account-2": { type: "api_key", key: "fixture-kimi-slot" },
		},
	});
	await t.fire("session_start");
	const modelsJson = JSON.parse(readFileSync(MODELS, "utf8"));
	const slot = modelsJson.providers?.["kimi-coding-account-2"];
	assert.ok(slot, "kimi-coding-account-2 must be provisioned into models.json");
	assert.equal(slot.api, "anthropic-messages");
	assert.equal(slot.baseUrl, "https://api.kimi.com/coding");
	assert.ok(
		Array.isArray(slot.models) &&
			slot.models.every(
				(model: unknown) =>
					!!model &&
					typeof model === "object" &&
					typeof (model as { id?: unknown }).id === "string",
			),
		"Pi's models.json schema requires model objects, not string ids",
	);
	assert.ok(slot.models.some((model: { id: string }) => model.id === "k3"));
	assert.equal(modelsJson.providers?.["kimi-coding-account-3"], undefined);
	// settings.json untouched — Pi owns defaults; we only provision resolution data.
	assert.equal(existsSync(SETTINGS), false);
});

test("string model ids already in models.json are rewritten as objects", async () => {
	writeFileSync(
		MODELS,
		JSON.stringify({
			providers: {
				"kimi-coding-account-2": {
					api: "anthropic-messages",
					baseUrl: "https://api.kimi.com/coding",
					models: ["k3", "k3-256k"],
				},
			},
		}),
	);
	const t = setup({
		accounts: {
			"kimi-coding-account-2": { type: "api_key", key: "fixture-kimi-slot" },
		},
	});
	await t.fire("session_start");
	const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers[
		"kimi-coding-account-2"
	];
	assert.ok(
		slot.models.every(
			(model: unknown) =>
				!!model &&
				typeof model === "object" &&
				typeof (model as { id?: unknown }).id === "string",
		),
	);
	assert.ok(slot.models.some((model: { id: string }) => model.id === "k3"));
});

test("a failover switch never rewrites settings.json — the user's base config stays in base form", async () => {
	const t = setup({
		accounts: {
			"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
		},
		current: { provider: "kimi-coding-account-2", id: "k3" },
		settings: { defaultProvider: "cursor", defaultModel: "cursor-grok-4.6" },
	});
	await t.fire("model_select", {
		model: { provider: "kimi-coding-account-2", id: "k3" },
	});
	const settings = JSON.parse(readFileSync(SETTINGS, "utf8"));
	assert.equal(settings.defaultProvider, "cursor");
	assert.equal(settings.defaultModel, "cursor-grok-4.6");
});

test("session_shutdown remembers the live model so the next start can restore it", async () => {
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "c", refresh: "cr" },
		},
		current: { provider: "cursor", id: "cursor-grok-4.6" },
	});
	await t.fire("session_shutdown");
	const state = t.readState();
	assert.deepEqual(state.lastUserModel, {
		provider: "cursor",
		id: "cursor-grok-4.6",
	});
	assert.equal(state.lastModelByFamily?.cursor, "cursor-grok-4.6");
});

test("add kimi points at the interactive subscription login, not a manual api key", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
	});
	await t.fire("session_start");
	await t.command("add kimi");
	const notice = t.rec.notifies.at(-1) ?? "";
	assert.match(notice, /kimi-coding-account-2/);
	assert.match(notice, /\/login/);
	assert.doesNotMatch(
		notice,
		/auth\.json/,
		"Kimi has a device-code OAuth flow; telling the user to paste an API key by hand was the bug",
	);
});

test("only-active preference persists without removing models from Pi", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("only-active on");
	const codex = [...t.rec.registrations]
		.reverse()
		.find((r) => r.provider === "openai-codex-account-2");
	assert.ok((codex?.models ?? 0) > 0, "inactive authenticated slots remain available through Pi");
	const anthropic = [...t.rec.registrations]
		.reverse()
		.find((r) => r.provider === "anthropic");
	assert.notEqual(anthropic?.models, 0, "the active provider keeps its models");
	const cfg = JSON.parse(readFileSync(CONFIG, "utf8"));
	assert.equal(cfg.onlyActive, true, "the flag must survive restarts via config");
	assert.ok(t.rec.notifies.at(-1)?.includes("only-active ON"));
});

test("failover under only-active preserves all registered routes", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("only-active on");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const lastSwitch = t.rec.setModels.at(-1) ?? "";
	assert.ok(
		lastSwitch.startsWith("openai-codex-account-2/"),
		`the failover must still reach the hidden account, got ${lastSwitch}`,
	);
	const codex = [...t.rec.registrations]
		.reverse()
		.find((r) => r.provider === "openai-codex-account-2");
	assert.ok(
		(codex?.models ?? 0) > 0,
		"the new active account must be visible in /model again",
	);
	// The spent account here is Pi's OWN `anthropic` provider, not a slot this extension
	// invented, so the filter must leave it alone — see the only-active invariant below.
	assert.ok(
		![...t.rec.registrations].some(
			(r) => r.provider === "anthropic" && r.models === 0,
		),
		"a provider Pi knows on its own is never emptied to narrow /model",
	);
	assert.ok(
		![...t.rec.registrations].some(
			(r) => r.provider === "openai-codex-account-2" && r.models === 0,
		),
		"independent Pi clients can still resolve every authenticated slot",
	);
});

test("only-active off restores every hidden provider", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("only-active"); // toggle on
	assert.ok(t.rec.notifies.at(-1)?.includes("only-active ON"));
	await t.command("only-active"); // toggle back off
	assert.ok(t.rec.notifies.at(-1)?.includes("only-active OFF"));
	const codex = [...t.rec.registrations]
		.reverse()
		.find((r) => r.provider === "openai-codex-account-2");
	assert.ok(
		(codex?.models ?? 0) > 0,
		"the hidden account's models must be restored",
	);
	const cfg = JSON.parse(readFileSync(CONFIG, "utf8"));
	assert.equal(cfg.onlyActive, false);
});

test("only-active re-apply on message_start is a no-op when nothing changed", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("only-active on");
	const before = t.rec.registrations.length;
	await t.fire("message_start", {});
	await t.fire("message_start", {});
	assert.equal(
		t.rec.registrations.length,
		before,
		"a steady registry must not be re-registered on every turn",
	);
});

test("immediate failover never injects a continuation user message", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoDiscover: true },
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.rec.continueCalls.length, 1);
	assert.equal(t.rec.sent.length, 0);
});
test("malformed config arrays are sanitized instead of crashing failover", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoDiscover: true,
			fallbacks: ["openai-codex-account-2", 42, null, ""],
			limitErrorPatterns: [null, "usage limit", 0],
			ignoreErrorPatterns: [false, "context window"],
		} as any,
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "usage limit reached");
	assert.equal(t.ctx.model.provider, "openai-codex-account-2");
});

test("corrupt pending target state is ignored safely on resume checks", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			pendingContinuationPrompt: "old pending prompt",
			pendingFrom: { provider: "anthropic" },
			pendingReason: "account cooldown expired",
			lastSwitches: [],
		} as any,
	});
	await t.fire("session_start");
	assert.ok(!t.readState().pendingFrom);
});

test("reload re-reads config from disk before handling the next failure", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { enabled: false, fallbacks: [] },
	});
	await t.fire("session_start");
	writeFileSync(
		CONFIG,
		`${JSON.stringify({ enabled: true, autoDiscover: false, fallbacks: ["openai-codex-account-2"] }, null, "\t")}\n`,
	);
	await t.command("reload");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.ctx.model.provider, "openai-codex-account-2");
});

test("disable blocks automatic failover and enable restores it", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoDiscover: true },
	});
	await t.fire("session_start");
	await t.command("disable");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.ctx.model.provider, "anthropic");

	await t.command("enable");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit again");
	assert.equal(t.ctx.model.provider, "openai-codex-account-2");
});

test("add cursor guides the user through subscription login, not API-key setup", async () => {
	installCursorProvider();
	try {
		const t = setup({ accounts: ONE_ACCOUNT });
		await t.command("add cursor");
		const notice = t.rec.notifies.at(-1) ?? "";
		assert.match(notice, /authenticate your Cursor subscription in the browser/);
		assert.doesNotMatch(notice, /api[_ -]?key/i);
	} finally {
		uninstallCursorProvider();
	}
});

// ---------------------------------------------------------------------------
// Cursor is optional: nothing about it may leak into a session that never asked
// ---------------------------------------------------------------------------

test(
	"includeCursor default-on never registers a phantom cursor slot nor warns while the Cursor provider is not installed",
	{ concurrency: false },
	async () => {
		uninstallCursorProvider();
		const t = setup({ accounts: ONE_ACCOUNT, config: { includeCursor: true } });

		await t.fire("session_start");
		await wait(120);
		await t.command("status");

		const status = t.rec.notifies.find((message) =>
			message.includes("Registered login slots"),
		);
		// A cursor slot backed by nothing would be offered by /login and could never work.
		assert.ok(status, "status output should be produced");
		assert.doesNotMatch(status, /cursor-account-\d/);
		// And no unsolicited `git clone` instructions for a provider the user never asked for.
		assert.equal(
			t.rec.notifies.some((message) =>
				message.includes("Cursor subscription support not found"),
			),
			false,
		);
		await t.fire("session_shutdown");
	},
);

test(
	"cloning the Cursor provider is enough: the spare cursor slot appears on the next rediscover",
	{ concurrency: false },
	async () => {
		uninstallCursorProvider();
		const t = setup({ accounts: ONE_ACCOUNT, config: { includeCursor: true } });
		await t.fire("session_start");
		await wait(120);

		installCursorProvider();
		try {
			await t.command("rediscover");
			await wait(120);
			await t.command("status");
			const status = t.rec.notifies
				.filter((message) => message.includes("Registered login slots"))
				.at(-1);
			assert.match(status ?? "", /cursor-account-2/);
		} finally {
			uninstallCursorProvider();
			await t.fire("session_shutdown");
		}
	},
);

test("remove codex drops the highest numbered authed alias slot", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex": {
			type: "oauth",
			access: "c1",
			refresh: "cr1",
			accountId: "codex-1",
		},
		"openai-codex-account-2": {
			type: "oauth",
			access: "c2",
			refresh: "cr2",
			accountId: "codex-2",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c3",
			refresh: "cr3",
			accountId: "codex-3",
		},
	};
	const t = setup({ accounts });
	await t.fire("session_start");
	await t.command("remove codex");
	const auth = JSON.parse(readFileSync(AUTH, "utf8"));
	assert.ok(!auth["openai-codex-account-3"]);
	assert.ok(auth["openai-codex-account-2"]);
	assert.ok(auth["openai-codex"]);
	const notice = t.rec.notifies.at(-1) ?? "";
	assert.match(notice, /removed openai-codex-account-3/);
});

test("remove <provider-id> deletes a specific slot from auth.json", async () => {
	const t = setup({ accounts: TWO_ACCOUNTS });
	await t.fire("session_start");
	await t.command("remove openai-codex-account-2");
	const auth = JSON.parse(readFileSync(AUTH, "utf8"));
	assert.ok(!auth["openai-codex-account-2"]);
	assert.ok(auth.anthropic);
});

for (const provider of ["opencode-go", "deepseek-account-2"]) {
	test(`remove accepts the authenticated unmanaged provider ${provider}`, async () => {
		const t = setup({ accounts: { ...ONE_ACCOUNT, [provider]: { type: "api_key", key: "fixture-key" } }, config: { childProxy: false } });
		try {
			await t.command(`remove ${provider}`);
			const auth = JSON.parse(readFileSync(AUTH, "utf8"));
			assert.equal(auth[provider], undefined);
			assert.ok(auth.anthropic);
			assert.match(t.rec.notifies.at(-1) ?? "", new RegExp(`removed ${provider}`));
		} finally { await t.fire("session_shutdown"); }
	});
}

for (const store of [
	{ delete: async () => { throw new Error("Read-only credential store"); } },
	{ modify: async () => { throw new Error("Deletion must not use modify"); } },
]) {
	test(`remove refuses an exposed ${"delete" in store ? "read-only" : "modify-only"} store without file-backed bypass`, async () => {
		const t = setup({ accounts: { ...ONE_ACCOUNT, "opencode-go": { type: "api_key", key: "fixture-go" } }, config: { childProxy: false } });
		try {
			t.ctx.modelRegistry.authStorage = store;
			const before = readFileSync(AUTH, "utf8");
			await t.command("remove opencode-go");
			assert.equal(readFileSync(AUTH, "utf8"), before);
			assert.match(t.rec.notifies.at(-1) ?? "", /deletion could not be confirmed/);
			assert.ok(!t.rec.notifies.some((message) => /removed opencode-go/.test(message)));
		} finally { await t.fire("session_shutdown"); }
	});
}

test("remove kimi resolves the highest numbered Kimi login", async () => {
	const t = setup({ accounts: {
		...ONE_ACCOUNT,
		"kimi-coding": { type: "api_key", key: "fixture-kimi-1" },
		"kimi-coding-account-2": { type: "api_key", key: "fixture-kimi-2" },
		"kimi-coding-account-3": { type: "api_key", key: "fixture-kimi-3" },
	}, config: { childProxy: false } });
	try {
		await t.command("remove kimi");
		const auth = JSON.parse(readFileSync(AUTH, "utf8"));
		assert.equal(auth["kimi-coding-account-3"], undefined);
		assert.ok(auth["kimi-coding-account-2"]);
		assert.ok(auth["kimi-coding"]);
	} finally { await t.fire("session_shutdown"); }
});

test("remove a model-qualified target never logs out its whole provider", async () => {
	const t = setup({ accounts: { ...ONE_ACCOUNT, "opencode-go": { type: "api_key", key: "fixture-go" } }, config: { childProxy: false } });
	try {
		const before = readFileSync(AUTH, "utf8");
		await t.command("remove opencode-go/glm-5.1");
		assert.equal(readFileSync(AUTH, "utf8"), before);
		assert.match(t.rec.notifies.at(-1) ?? "", /exclude opencode-go\/glm-5\.1/);
	} finally { await t.fire("session_shutdown"); }
});

test("missing Kimi login is distinguished from a remaining model catalog", async () => {
	const t = setup({ accounts: ONE_ACCOUNT, config: { childProxy: false } });
	try {
		await t.command("remove kimi-coding-account-2");
		assert.match(t.rec.notifies.at(-1) ?? "", /no stored credential.*kimi-coding-account-2/i);
		assert.match(t.rec.notifies.at(-1) ?? "", /exclude/);
	} finally { await t.fire("session_shutdown"); }
});

test("provider exclusion persists across reload and rediscovery without deleting auth or models", async () => {
	const t = setup({ accounts: { ...ONE_ACCOUNT, "opencode-go": { type: "api_key", key: "fixture-go" } },
		current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { childProxy: false, fallbacks: ["opencode-go"] } });
	try {
		const authBefore = readFileSync(AUTH, "utf8");
		const modelsBefore = existsSync(MODELS) ? readFileSync(MODELS, "utf8") : undefined;
		const registryBefore = t.ctx.modelRegistry.getAll();
		await t.command("exclude opencode-go");
		assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).excludedProviders, ["opencode-go"]);
		for (const command of ["status", "rediscover", "reload", "status"]) await t.command(command);
		const status = t.rec.notifies.at(-1) ?? "";
		assert.doesNotMatch(status.split("\n").find((line) => line.startsWith("Rotation (")) ?? "", /opencode-go/);
		assert.match(status, /Excluded providers: opencode-go/);
		await t.command("models");
		assert.doesNotMatch(t.rec.notifies.at(-1) ?? "", /  opencode-go:/);
		assert.equal(readFileSync(AUTH, "utf8"), authBefore);
		assert.equal(existsSync(MODELS) ? readFileSync(MODELS, "utf8") : undefined, modelsBefore);
		assert.deepEqual(t.ctx.modelRegistry.getAll(), registryBefore);
		assert.deepEqual(t.rec.setModels, [], "excluding a destination must not switch the active route");
		await t.command("include opencode-go");
		assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).excludedProviders, []);
		await t.command("status");
		assert.match((t.rec.notifies.at(-1) ?? "").split("\n").find((line) => line.startsWith("Rotation (")) ?? "", /opencode-go/);
	} finally { await t.fire("session_shutdown"); }
});

test("rotation exclusions dominate configured fallbacks in both discovery modes", async () => {
	for (const autoDiscover of [true, false]) {
		const t = setup({ accounts: { ...TWO_ACCOUNTS, "opencode-go": { type: "api_key", key: "fixture-go" } },
			current: { provider: "anthropic", id: "claude-opus-4-8" }, config: {
				childProxy: false, autoDiscover, excludedProviders: ["opencode-go"],
				fallbacks: ["opencode-go/claude-opus-4-8", "openai-codex-account-2"],
			} });
		try {
			await t.command("next");
			assert.equal(t.ctx.model.provider, "openai-codex-account-2");
		} finally { await t.fire("session_shutdown"); }
	}
});

test("exact model exclusion preserves its provider and other accounts' same model", async () => {
	const accounts = { ...ONE_ACCOUNT, "opencode-go": { type: "api_key", key: "fixture-go" }, "deepseek": { type: "api_key", key: "fixture-deepseek" } };
	const t = setup({ accounts, current: { provider: "anthropic", id: "claude-opus-4-8" },
		hostModelsByProvider: { "opencode-go": ["claude-opus-4-8", "claude-opus-4-5"], deepseek: ["claude-opus-4-8"] },
		config: { childProxy: false, fallbacks: ["opencode-go/claude-opus-4-8", "opencode-go", "deepseek"] } });
	try {
		const authBefore = readFileSync(AUTH, "utf8");
		await t.command("exclude opencode-go/claude-opus-4-8");
		assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).excludedModels, ["opencode-go/claude-opus-4-8"]);
		await t.command("next");
		assert.equal(t.ctx.model.provider, "opencode-go");
		assert.equal(t.ctx.model.id, "claude-opus-4-5");
		await t.command("next");
		assert.equal(t.ctx.model.provider, "deepseek");
		assert.equal(t.ctx.model.id, "claude-opus-4-8");
		assert.equal(readFileSync(AUTH, "utf8"), authBefore);
		await t.command("include opencode-go/claude-opus-4-8");
		assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).excludedModels, []);
	} finally { await t.fire("session_shutdown"); }
});

test("excluding a catalog-only Kimi account is reversible without a login", async () => {
	const t = setup({ accounts: ONE_ACCOUNT, config: { childProxy: false } });
	try {
		const authBefore = readFileSync(AUTH, "utf8");
		await t.command("exclude kimi-coding-account-2");
		assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).excludedProviders, ["kimi-coding-account-2"]);
		assert.equal(readFileSync(AUTH, "utf8"), authBefore);
		await t.command("include kimi-coding-account-2");
		assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).excludedProviders, []);
	} finally { await t.fire("session_shutdown"); }
});

test("explicit switch can still select an excluded provider without re-enabling its rotation", async () => {
	const t = setup({ accounts: { ...ONE_ACCOUNT, "opencode-go": { type: "api_key", key: "fixture-go" } },
		current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { childProxy: false, excludedProviders: ["opencode-go"] } });
	try {
		await t.command("switch opencode-go");
		assert.equal(t.ctx.model.provider, "opencode-go");
		await t.command("status");
		assert.doesNotMatch((t.rec.notifies.at(-1) ?? "").split("\n").find((line) => line.startsWith("Rotation (")) ?? "", /opencode-go/);
	} finally { await t.fire("session_shutdown"); }
});

test("exclusion config mutation retains fresh disk exclusions and unrelated settings", async () => {
	const t = setup({ accounts: { ...ONE_ACCOUNT, "opencode-go": { type: "api_key", key: "fixture-go" } }, config: { childProxy: false } });
	try {
		const disk = JSON.parse(readFileSync(CONFIG, "utf8"));
		writeFileSync(CONFIG, JSON.stringify({ ...disk, excludedProviders: ["deepseek"], futureSetting: { keep: true } }));
		await t.command("exclude opencode-go");
		await t.command("exclude opencode-go");
		const saved = JSON.parse(readFileSync(CONFIG, "utf8"));
		assert.deepEqual(saved.excludedProviders, ["deepseek", "opencode-go"]);
		assert.deepEqual(saved.futureSetting, { keep: true });
	} finally { await t.fire("session_shutdown"); }
});

test("exclusion save failure preserves malformed config and does not change runtime rotation", async () => {
	const t = setup({ accounts: { ...ONE_ACCOUNT, "opencode-go": { type: "api_key", key: "fixture-go" } }, config: { childProxy: false } });
	try {
		writeFileSync(CONFIG, "{broken config");
		await t.command("exclude opencode-go");
		assert.equal(readFileSync(CONFIG, "utf8"), "{broken config");
		assert.match(t.rec.notifies.at(-1) ?? "", /could not save.*unchanged/i);
		await t.command("status");
		assert.match((t.rec.notifies.at(-1) ?? "").split("\n").find((line) => line.startsWith("Rotation (")) ?? "", /opencode-go/);
	} finally { await t.fire("session_shutdown"); }
});

test("automatic quota failover skips excluded managed destinations", async () => {
	const t = setup({ accounts: { ...TWO_ACCOUNTS, "opencode-go": { type: "api_key", key: "fixture-go" } },
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { childProxy: false, autoContinue: false, excludedProviders: ["openai-codex-account-2"] } });
	try {
		await finishError(t, "anthropic", "claude-opus-4-8", "429 quota exhausted");
		assert.equal(t.ctx.model.provider, "opencode-go");
		assert.ok(t.rec.setModels.every((route) => !route.startsWith("openai-codex-account-2/")));
	} finally { await t.fire("session_shutdown"); }
});

test("routed compaction skips excluded provider and model destinations", async () => {
	const t = setup({ accounts: { ...TWO_ACCOUNTS, "opencode-go": { type: "api_key", key: "fixture-go" }, deepseek: { type: "api_key", key: "fixture-deepseek" } },
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 3_600_000 }, compactionAuth: { ok: false },
		config: { childProxy: false, excludedProviders: ["anthropic"], excludedModels: ["opencode-go/claude-opus-4-8"] } });
	try {
		await t.fire("session_before_compact", {
			reason: "overflow", preparation: { messagesToSummarize: [], firstKeptEntryId: "e1", tokensBefore: 250000 },
			signal: { aborted: false },
		});
		assert.deepEqual(t.rec.compactionAuthFor, ["deepseek/claude-opus-4-8"]);
	} finally { await t.fire("session_shutdown"); }
});

test("background fallback skips excluded preferred destinations but permits an explicit initial route", async () => {
	const current = { provider: "anthropic", id: "claude-opus-4-8" };
	const excluded = { provider: "opencode-go", id: "claude-opus-4-8" };
	const t = setup({ accounts: { ...TWO_ACCOUNTS, [excluded.provider]: { type: "api_key", key: "fixture-go" } }, current,
		config: { childProxy: false, excludedProviders: [excluded.provider] } });
	try {
		await t.fire("session_start");
		const router = t.completionRouter();
		assert.ok(router);
		const initial = await router.select({ ...completionRequest("initial-explicit", 1, current), preferredModels: [excluded] });
		assert.deepEqual(initial, { action: "route", model: excluded });
		const refused = completionAttempt("fallback-exclusion", 1, current, { status: 429, errorMessage: "429 quota exhausted" });
		await router.onAttempt?.(refused);
		const fallback = await router.select({ ...completionRequest("fallback-exclusion", 2, current, [refused]), preferredModels: [excluded] });
		assert.equal(fallback.action, "route");
		assert.equal(fallback.model.provider, "openai-codex-account-2");
		assert.deepEqual(t.ctx.model, current);
	} finally { await t.fire("session_shutdown"); }
});

test("model inclusion does not undo a separate provider exclusion", async () => {
	const t = setup({ accounts: { ...ONE_ACCOUNT, "opencode-go": { type: "api_key", key: "fixture-go" } }, config: { childProxy: false } });
	try {
		await t.command("exclude opencode-go");
		await t.command("exclude opencode-go/claude-opus-4-8");
		await t.command("include opencode-go/claude-opus-4-8");
		const saved = JSON.parse(readFileSync(CONFIG, "utf8"));
		assert.deepEqual(saved.excludedProviders, ["opencode-go"]);
		assert.deepEqual(saved.excludedModels, []);
		assert.match(t.rec.notifies.at(-1) ?? "", /Provider opencode-go remains excluded/);
	} finally { await t.fire("session_shutdown"); }
});

test("invalid or ambiguous exclusion arguments do not mutate config", async () => {
	const t = setup({ accounts: { ...ONE_ACCOUNT, "opencode-go": { type: "api_key", key: "fixture-go" } }, config: { childProxy: false } });
	try {
		const before = readFileSync(CONFIG, "utf8");
		for (const command of ["exclude", "include", "exclude codex", "exclude unknown-provider", "exclude opencode-go deepseek", "exclude opencode-go/*", "include opencode-go/*"]) {
			await t.command(command);
			assert.equal(readFileSync(CONFIG, "utf8"), before, command);
		}
	} finally { await t.fire("session_shutdown"); }
});

test("busy config lock leaves exclusion unapplied and a later retry succeeds", async () => {
	const lockfile = createRequire(import.meta.url)("proper-lockfile") as { lockSync(path: string, options: object): () => void };
	const t = setup({ accounts: { ...ONE_ACCOUNT, "opencode-go": { type: "api_key", key: "fixture-go" } }, config: { childProxy: false } });
	const before = readFileSync(CONFIG, "utf8");
	const release = lockfile.lockSync(CONFIG, { realpath: false });
	try {
		await t.command("exclude opencode-go");
		assert.equal(readFileSync(CONFIG, "utf8"), before);
		assert.match(t.rec.notifies.at(-1) ?? "", /could not save.*unchanged/i);
	} finally { release(); }
	try {
		await t.command("status");
		assert.match((t.rec.notifies.at(-1) ?? "").split("\n").find((line) => line.startsWith("Rotation (")) ?? "", /opencode-go/);
		await t.command("exclude opencode-go");
		assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).excludedProviders, ["opencode-go"]);
	} finally { await t.fire("session_shutdown"); }
});

test("remove anthropic with only the base slot removes that credential", async () => {
	const t = setup({ accounts: ONE_ACCOUNT });
	await t.fire("session_start");
	await t.command("remove anthropic");
	const auth = JSON.parse(readFileSync(AUTH, "utf8"));
	assert.ok(!auth.anthropic);
});

test("credential deletion uses the host lock and preserves a concurrent unrelated update", async () => {
	const initial = {
		"openai-codex-account-2": { type: "oauth", access: "old", refresh: "old-refresh" },
		unrelated: { type: "api_key", key: "keep-me" },
	};
	writeFileSync(AUTH, JSON.stringify(initial));
	const storage = {
		delete: async (provider: string) => {
			// Model the host's locked operation observing the latest file, after another process added
			// a credential. A whole-file read/overwrite in the extension would erase this entry.
			const latest = JSON.parse(readFileSync(AUTH, "utf8"));
			latest.concurrentLogin = { type: "oauth", access: "new", refresh: "new-refresh" };
			delete latest[provider];
			writeFileSync(AUTH, JSON.stringify(latest));
		},
	};

	assert.equal(await removeCredentialFromAuthStorage(storage, "openai-codex-account-2"), true);
	const auth = JSON.parse(readFileSync(AUTH, "utf8"));
	assert.equal(auth["openai-codex-account-2"], undefined);
	assert.equal(auth.unrelated.key, "keep-me");
	assert.equal(auth.concurrentLogin.access, "new");
});

test("credential deletion refuses modify-only hosts because undefined means no change in Pi", async () => {
	let modified = "";
	const storage = {
		modify: async (provider: string, fn: (current: unknown) => unknown) => {
			modified = provider;
			assert.equal(await fn({ type: "oauth" }), undefined);
		},
	};
	assert.equal(await removeCredentialFromAuthStorage(storage, "anthropic"), false);
	assert.equal(modified, "");
});

test("real Pi AuthStorage deletes against latest disk state and preserves another storage instance's login", async () => {
	const { AuthStorage } = await import(new URL(
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js", import.meta.url).href);
	const root = mkdtempSync(join(tmpdir(), "real-auth-delete-"));
	const path = join(root, "auth.json");
	try {
		writeFileSync(path, JSON.stringify({ obsolete: { type: "api_key", key: "fixture-old" } }));
		const first = AuthStorage.create(path);
		const second = AuthStorage.create(path);
		await second.modify("new-login", () => ({ type: "api_key", key: "fixture-new" }));
		assert.equal(await removeCredentialFromAuthStorage(first, "obsolete"), true);
		const result = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(result.obsolete, undefined);
		assert.equal(result["new-login"].key, "fixture-new");
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("removing a shadow-backed slot also removes its parent-only OAuth sidecar", async () => {
	const slot = "openai-codex-account-2";
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			[slot]: { type: "oauth", access: "c", refresh: "cr", accountId: "codex-2" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slot]?.type, "api_key");
	assert.ok(JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"))[slot]);

	await t.command(`remove ${slot}`);
	assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slot], undefined);
	assert.equal(JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"))[slot], undefined);
	await t.fire("session_shutdown");
});

test("remove without args prints usage", async () => {
	const t = setup({ accounts: ONE_ACCOUNT });
	await t.command("remove");
	const notice = t.rec.notifies.at(-1) ?? "";
	assert.match(notice, /usage:.*remove/i);
});

test("gateway page: HTTP 504 beats SVG digits, stays private and retries only the original route", async () => {
	const provider = "openai-codex-account-8", id = "gpt-6.3-astra";
	const t = setup({ accounts: {
		[provider]: { type: "oauth", access: "a", refresh: "r", accountId: "one" },
		"openai-codex-account-3": { type: "oauth", access: "b", refresh: "s", accountId: "two" },
	}, current: { provider, id }, hostCodexModels: [id, "gpt-6-luna"], omitContinueAgent: true,
		config: { childProxy: false, transientCooldownMs: 25, pendingPollMs: 25, debugLog: true } });
	try {
		await t.fire("session_start");
		await t.fire("agent_start");
		t.beforeReq({});
		await t.fire("after_provider_response", { status: 504, headers: {} });
		await t.fire("after_provider_response", { request: { kind: "background", model: { provider, id } }, status: 401, headers: {} });
		const html = '<html><svg><path d="M0.4015 1429.4"/></svg>PRIVATE_GATEWAY_DETAIL Gateway time-out</html>';
		const message = assistantError(provider, id, html);
		const result = await t.fire("message_end", { message });
		assert.deepEqual(t.rec.setModels, [], "a gateway outage must not rotate credentials");
		assert.equal(t.readState().pendingFrom, provider + "/" + id);
		assert.equal(t.readState().exhaustedUntilByProvider?.[provider], undefined);
		assert.equal(t.readState().invalidatedByProvider?.[provider], undefined);
		assert.match(result?.message?.errorMessage ?? "", /HTTP 504/);
		t.setIdle(true);
		await t.fire("agent_end", { messages: [result.message] });
		await wait(1100);
		assert.equal(t.rec.sent.length, 1);
		assert.match(t.rec.sent[0].prompt, /retrying openai-codex-account-8\/gpt-6\.3-astra/);
		assert.doesNotMatch(JSON.stringify([t.readState(), t.rec.sent, t.rec.notifies, readDebugLog(), result]), /PRIVATE_GATEWAY_DETAIL/);
	} finally { await t.fire("session_shutdown"); }
});

test("gateway status is single-response evidence; neither numeric substrings nor an old 5xx can route an error", async () => {
	const provider = "anthropic", id = "claude-opus-4-8";
	const t = setup({ current: { provider, id }, config: { childProxy: false } });
	const fail = (error: string) => t.fire("message_end", { message: assistantError(provider, id, error) });
	try {
		await t.fire("session_start");
		await t.fire("agent_start");
		const response = (status: number) => t.fire("after_provider_response", { status, headers: {} });
		await response(504);
		t.beforeReq({});
		await fail("unclassified 14018 tokens; id=b429e504f");
		await response(502);
		await response(200);
		await fail("unknown error");
		await response(504);
		await fail("context window exceeded");
		await fail("another unknown error");
		await response(503);
		await fail("This content was flagged for possible cybersecurity risk");
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(t.readState().pendingFrom, undefined);
		await response(504);
		await fail("401 Unauthorized");
		assert.equal(t.rec.setModels.length, 1, "explicit later refusal still owns the error");
	} finally { await t.fire("session_shutdown"); }
});

test("transient overload retries the same account instead of rotating siblings", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "d",
			refresh: "dr",
			accountId: "codex-4",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { transientCooldownMs: 500, pendingPollMs: 200 },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Codex err: Our servers are currently overloaded. Please try again later.",
	);
	assert.equal(
		t.rec.setModels.length,
		0,
		"transient overload must not switch to a sibling account",
	);
	assert.ok(
		t.readState().pendingFrom && t.readState().pendingReason,
		"pending retry must be armed",
	);
	await wait(1300);
	assert.equal(
		t.rec.setModels.length,
		0,
		"retry must stay on the same account",
	);
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"resume must fire after cooldown",
	);
	assert.equal(t.rec.sent.length, 0);
});

test("a successful Pi-native retry cancels the extension's same-route wake", async () => {
	const provider = "kimi-coding";
	const t = setup({
		accounts: {
			[provider]: { type: "oauth", access: "k1", refresh: "kr1" },
		},
		current: { provider, id: "k3" },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
	});
	await t.fire("session_start");
	await t.fire("agent_start");

	const error = assistantError(provider, "k3", "500 server_error");
	await t.fire("message_end", { message: error });
	assert.equal(t.readState().pendingFrom, "kimi-coding/k3");

	// Pi retries inside the same session run. A successful response makes the extension-owned
	// wake obsolete immediately; otherwise it fires after the successful turn and duplicates work.
	await t.fire("after_provider_response", { status: 200, headers: {} });
	assert.equal(t.readState().pendingFrom, undefined, "success must retire pending recovery");
	await wait(1100);
	assert.equal(t.rec.continueCalls.length, 0, "no stale continuation may follow success");
	assert.equal(t.rec.sent.length, 0, "no synthetic retry prompt may follow success");
});

test("a second consecutive transient error keeps the route and a native success cancels its wake", async () => {
	// Owner correction 2026-09-16: even repeated 500s are not quota evidence.
	// Native retries count toward the bound, but must never authorize route switching.
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "kimi-coding", id: "k3" },
		config: { providerOrder: ["anthropic", "kimi-coding"] },
	});
	await t.fire("session_start");
	await t.fire("agent_start");

	const first = assistantError("kimi-coding", "k3", "500 server_error");
	await t.fire("message_end", { message: first });
	assert.equal(t.rec.setModels.length, 0, "one same-route retry is allowed");
	assert.equal(t.readState().pendingFrom, "kimi-coding/k3");

	// This is the failed Pi-native retry in the same chain: no new before_agent_start/agent_start.
	const second = assistantError("kimi-coding", "k3", "500 server_error");
	await t.fire("message_end", { message: second });

	assert.deepEqual(t.rec.setModels, [], "neither a sibling nor another provider may be selected");
	assert.equal(t.readState().pendingFrom, "kimi-coding/k3");
	assert.equal(t.readState().exhaustedUntilByProvider?.["kimi-coding"], undefined);

	// Success must win the race against our same-route wake without a duplicate prompt.
	await t.fire("after_provider_response", { status: 200, headers: {} });
	assert.equal(t.readState().pendingFrom, undefined);
	await wait(1100);
	assert.equal(t.rec.continueCalls.length, 0);
	assert.equal(t.rec.sent.length, 0);
});

test("temporary failures preserve the selected provider and do not poison quota health", async () => {
	installCursorProvider();
	try {
		for (const error of [
			"Provider finish_reason: error\nCursor Run stalled: no useful output for 5m; stream timed out",
			"503 server overloaded",
		]) {
			const t = setup({
				accounts: {
					cursor: { type: "oauth", access: "c1", refresh: "cr1" },
					anthropic: { type: "oauth", access: "a", refresh: "ar" },
				},
				current: { provider: "cursor", id: "cursor-grok-4.6" },
				config: { includeCursor: true, transientCooldownMs: 25, pendingPollMs: 25 },
				omitContinueAgent: true,
			});
			await t.fire("session_start");
			await finishError(t, "cursor", "cursor-grok-4.6", error);
			assert.deepEqual(t.rec.setModels, [], "temporary failure is not permission to switch");
			assert.equal(t.readState().exhaustedUntilByProvider?.cursor, undefined);
			assert.equal(t.readState().pendingFrom, "cursor/cursor-grok-4.6");
			await wait(1100);
			assert.equal(t.rec.sent.length, 1, "the same route must actually resume");
			await t.fire("before_agent_start", {});
			assert.deepEqual(t.rec.setModels, [], "preflight must not undo same-route recovery");
			await finishError(t, "cursor", "cursor-grok-4.6", error);
			assert.deepEqual(t.rec.setModels, [], "repetition still is not quota evidence");
			assert.equal(t.readState().exhaustedUntilByProvider?.cursor, undefined);
			await t.fire("session_shutdown");
		}
	} finally {
		uninstallCursorProvider();
	}
});

test("a Cursor transport stall retries the exact route even with healthy alternatives", async () => {
	installCursorProvider();
	try {
		const t = setup({
			accounts: {
				cursor: { type: "oauth", access: "c1", refresh: "cr1" },
				"cursor-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
				anthropic: { type: "oauth", access: "a", refresh: "ar" },
			},
			current: { provider: "cursor", id: "cursor-grok-4.6" },
			config: { includeCursor: true, providerOrder: ["cursor", "anthropic"], transientCooldownMs: 1 },
		});
		await t.fire("session_start");
		await t.fire("agent_start");
		const stall = () => assistantError(
			"cursor",
			"cursor-grok-4.6",
			"Provider finish_reason: error\nCursor produced no output for 1m; stream timed out",
		);

		await t.fire("message_end", { message: stall() });
		assert.deepEqual(t.rec.setModels, [], "a dead Run is not a dead account");
		assert.equal(t.readState().pendingFrom, "cursor/cursor-grok-4.6");
		assert.equal(t.readState().exhaustedUntilByProvider?.cursor, undefined);
		assert.equal(
			t.readState().exhaustedUntilByProvider?.["cursor-account-2"],
			undefined,
			"the healthy sibling is neither selected nor cooled",
		);

		// HTTP 200 retires a duplicate wake but is not a completed response.
		await t.fire("after_provider_response", { status: 200, headers: {} });
		assert.equal(t.readState().pendingFrom, undefined);

		await t.fire("message_end", { message: stall() });
		assert.deepEqual(t.rec.setModels, [], "a second stall cannot authorize fallback either");
		assert.equal(t.readState().pendingFrom, "cursor/cursor-grok-4.6");
	} finally {
		uninstallCursorProvider();
	}
});

test("a lone stalled Cursor route stops after bounded retries without quota cooldown", async () => {
	installCursorProvider();
	try {
		const t = setup({
			accounts: {
				cursor: { type: "oauth", access: "c1", refresh: "cr1" },
			},
			current: { provider: "cursor", id: "cursor-grok-4.6" },
			config: { includeCursor: true, providerOrder: ["cursor"], transientCooldownMs: 1 },
		});
		await t.fire("session_start");
		await t.fire("agent_start");

		for (let attempt = 1; attempt <= 4; attempt++) {
			await t.fire("message_end", {
				message: assistantError(
					"cursor", "cursor-grok-4.6",
					"Provider finish_reason: error\nCursor Run stalled: no useful output for 5m; stream timed out",
				),
			});
			assert.equal(t.readState().pendingFrom, attempt < 4 ? "cursor/cursor-grok-4.6" : undefined);
		}
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(t.readState().exhaustedUntilByProvider?.cursor, undefined);
		assert.ok(t.rec.notifies.some((message) => /stopped after 4 failed attempts.*NOT changed/.test(message)));
		await wait(1100);
		assert.equal(t.rec.continueCalls.length, 0, "the stopped wake cannot revive itself");
	} finally {
		uninstallCursorProvider();
	}
});

test("a Cursor stall wake resumes Cursor despite alternative same-model capacity", async () => {
	installCursorProvider();
	try {
		const t = setup({
			accounts: {
				cursor: { type: "oauth", access: "c1", refresh: "cr1" },
				"openai-codex-account-2": {
					type: "oauth",
					access: "o2",
					refresh: "or2",
					accountId: "codex-2",
				},
			},
			current: { provider: "cursor", id: "cursor-grok-4.6" },
			config: {
				includeCursor: true,
				providerOrder: ["cursor", "openai-codex"],
				preferredModels: { "openai-codex": ["cursor-grok-4.6"] },
				transientCooldownMs: 1,
				pendingPollMs: 25,
			},
			hostModelsByProvider: {
				"openai-codex-account-2": ["cursor-grok-4.6"],
			},
			seedState: {
				stateVersion: 5,
				exhaustedUntilByProvider: {},
				exhaustedUntilByModel: {},
				lastProbeAtByProvider: {},
				invalidatedByProvider: {},
				lastSwitches: [],
				usageByProvider: {
					cursor: {
						provider: "cursor",
						family: "cursor",
						fetchedAt: Date.now(),
						serviceable: true,
						primary: { usedPercent: 2, resetAt: Date.now() + 60_000 },
					},
				},
			},
			omitContinueAgent: true,
		});
		await t.fire("session_start");
		await t.fire("agent_start");

		await t.fire("message_end", {
			message: assistantError(
				"cursor",
				"cursor-grok-4.6",
				"Provider finish_reason: error\nCursor Run stalled: no upstream frames for 1m; stream timed out",
			),
		});
		assert.deepEqual(t.rec.setModels, []);

		await wait(1100);
		assert.deepEqual(t.rec.setModels, [], "the wake must preserve the selected route");
		assert.equal(t.rec.sent.length, 1, "Cursor must continue the interrupted task");
		assert.match(String(t.rec.sent[0].prompt), /retrying cursor\/cursor-grok-4.6/);
	} finally {
		uninstallCursorProvider();
	}
});

test("Cursor stall evidence survives tool-use progress until the task actually finishes", async () => {
	installCursorProvider();
	try {
		const t = setup({
			accounts: {
				cursor: { type: "oauth", access: "c1", refresh: "cr1" },
				"cursor-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
				anthropic: { type: "oauth", access: "a", refresh: "ar" },
			},
			current: { provider: "cursor", id: "cursor-grok-4.6" },
			config: { includeCursor: true, providerOrder: ["cursor", "anthropic"], transientCooldownMs: 1 },
		});
		await t.fire("session_start");
		await t.fire("agent_start");
		const stall = (provider: string) => assistantError(
			provider,
			"cursor-grok-4.6",
			"Provider finish_reason: error\nCursor Run stalled: no upstream frames for 1m; stream timed out",
		);

		await t.fire("message_end", { message: stall("cursor") });
		assert.deepEqual(t.rec.setModels, []);
		await t.fire("after_provider_response", { status: 200, headers: {} });

		await t.fire("message_end", {
			message: {
				role: "assistant",
				provider: "cursor",
				model: "cursor-grok-4.6",
				stopReason: "toolUse",
				timestamp: messageTimestamp++,
				content: [{ type: "toolCall", id: "cursor-progress", name: "read", arguments: { path: "README.md" } }],
			},
		});

		// Tool progress cannot erase the task's bounded stall history.
		for (let attempt = 2; attempt <= 4; attempt++) {
			await t.fire("message_end", { message: stall("cursor") });
		}
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(t.readState().pendingFrom, undefined, "four stalls stop even across successful tools");
	} finally {
		uninstallCursorProvider();
	}
});

test("repeated transient errors still resume the same route when Pi has no native retry left", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
		},
		current: { provider: "kimi-coding", id: "k3" },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(t, "kimi-coding", "k3", "500 server_error");

	await wait(1100);
	assert.equal(t.rec.sent.length, 1, "the first failure gets its one same-route retry");
	await t.fire("before_agent_start", {});
	await finishError(t, "kimi-coding", "k3", "500 server_error");
	assert.deepEqual(t.rec.setModels, []);
	assert.equal(t.readState().pendingFrom, "kimi-coding/k3");

	await wait(1100);
	assert.equal(t.rec.sent.length, 2, "without native retry, the same-route wake must continue");
	assert.match(String(t.rec.sent[1].prompt), /retrying kimi-coding\/k3/);
});

test("hyphenated Invalid API-key immediately invalidates Alibaba and fails over", async () => {
	const accounts: Account = {
		alibaba: { type: "api_key", key: "bad-key" },
		cursor: { type: "oauth", access: "c-tok", refresh: "c-ref" },
	};
	const t = setup({
		accounts,
		current: { provider: "alibaba", id: "qwen3.7-max" },
		config: {
			fallbacks: ["cursor/composer-2.5", "alibaba"],
			includeCursor: true,
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"alibaba",
		"qwen3.7-max",
		"401 Invalid API-key provided. For details, see: https://www.alibabacloud.com/help/en/model-studio/error-code#apikey-error",
	);
	const state = t.readState();
	assert.ok(
		state.invalidatedByProvider?.alibaba,
		"bad Alibaba API-key must invalidate the slot immediately",
	);
	assert.notEqual(
		t.ctx.model.provider,
		"alibaba",
		"must not keep serving requests on invalidated Alibaba",
	);
});

test("pending resume after auth failure does not rotate back to the same provider", async () => {
	const accounts: Account = {
		alibaba: { type: "api_key", key: "bad-key" },
		cursor: { type: "oauth", access: "c-tok", refresh: "c-ref" },
	};
	const t = setup({
		accounts,
		current: { provider: "alibaba", id: "qwen3.7-max" },
		config: {
			fallbacks: ["cursor/composer-2.5", "alibaba"],
			includeCursor: true,
			pendingPollMs: 200,
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"alibaba",
		"qwen3.7-max",
		"401 Invalid API-key provided. For details, see: https://www.alibabacloud.com/help/en/model-studio/error-code#apikey-error",
	);
	const switches = t.readState().lastSwitches ?? [];
	const selfSwitch = switches.find(
		(s: { from?: string; to?: string }) => s.from === s.to,
	);
	assert.equal(
		selfSwitch,
		undefined,
		"failover must never record alibaba -> alibaba",
	);
});

// ---------------------------------------------------------------------------
// v1.12.0 robustness: no spurious resume, account-aware compaction, watchdog
// ---------------------------------------------------------------------------

function okAssistant(provider: string, model: string) {
	return {
		role: "assistant",
		content: [],
		provider,
		model,
		stopReason: "stop",
		timestamp: messageTimestamp++,
	};
}

test("does not re-resume from a successful assistant turn (the 'Cannot continue from message role: assistant' bug)", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
	});
	await t.fire("before_agent_start", {});
	// A real 429 switches to codex and resumes the interrupted work exactly once.
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	t.setIdle(true);
	await t.fire("agent_end", { messages: [err] });
	assert.equal(t.rec.continueCalls.length, 1, "the error turn resumes once");

	// The switched-to account then completes a SUCCESSFUL turn. This agent_end consumes the
	// internal dispatch flag.
	const ok = okAssistant("openai-codex-account-2", "gpt-5.5");
	await t.fire("agent_end", { messages: [ok] });
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"a successful turn is never resumed",
	);

	// A LATER agent_end (e.g. the agent ran another tool loop) with a successful tail. The old
	// bug re-dispatched a resume here because currentPromptSwitch was still set, and
	// pi.continueAgent() then threw "Cannot continue from message role: assistant".
	await t.fire("agent_end", { messages: [ok] });
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"must never resume from a completed assistant message",
	);
});

test("successful completion cancels a pending same-model retry", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	try {
		await finishError(t, "anthropic", "claude-opus-4-8", "500 server error");
		assert.ok(t.readState().pendingFrom, "a retry must be pending before completion");
		const ok = okAssistant("anthropic", "claude-opus-4-8");
		await t.fire("message_end", { message: ok });
		await t.fire("agent_end", { messages: [ok] });
		assert.equal(t.readState().pendingFrom, undefined, "completion must clear the pending retry");
		await wait(1100);
		assert.equal(t.rec.sent.length, 0, "completed work must not receive a synthetic retry prompt");
		assert.equal(t.rec.continueCalls.length, 0);
	} finally {
		await t.fire("session_shutdown");
	}
});

test("successful completion cancels a resume already waiting for the host to go idle", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
	});
	try {
		await t.fire("before_agent_start", {});
		const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
		await t.fire("message_end", { message: err });
		const pending = t.fire("agent_end", { messages: [err] });
		await wait(30);
		await t.fire("agent_end", { messages: [okAssistant(t.ctx.model.provider, t.ctx.model.id)] });
		t.setIdle(true);
		await pending;
		assert.equal(t.rec.continueCalls.length, 0, "an in-flight resume must not restart completed work");
		assert.equal(t.rec.sent.length, 0);
	} finally {
		t.setIdle(true);
		await t.fire("session_shutdown");
	}
});

test("successful completion cancels a retry waiting for its model switch", async () => {
	let release: () => void = () => {};
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	let switchStarted = false;
	let blockSwitch = false;
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
		omitContinueAgent: true,
		setModelBlocks: async () => {
			if (blockSwitch) {
				switchStarted = true;
				await blocked;
			}
		},
	});
	await t.fire("session_start");
	try {
		await finishError(t, "anthropic", "claude-opus-4-8", "500 server error");
		t.setCurrent("anthropic", "claude-sonnet-4-6");
		blockSwitch = true;
		await wait(1100);
		assert.ok(switchStarted, "the retry must be waiting for its model switch");
		await t.fire("agent_end", { messages: [okAssistant(t.ctx.model.provider, t.ctx.model.id)] });
		release();
		await wait(30);
		assert.equal(t.rec.sent.length, 0, "a completed model switch must not inject a stale retry");
		assert.equal(t.readState().pendingFrom, undefined);
	} finally {
		release();
		await t.fire("session_shutdown");
	}
});

test("successful completion cancels prompt injection after a pending continuation rejects", async () => {
	let release: () => void = () => {};
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
		continueBlocks: async () => {
			await blocked;
			throw new Error("Cannot continue from message role: assistant");
		},
	});
	await t.fire("session_start");
	try {
		await finishError(t, "anthropic", "claude-opus-4-8", "500 server error");
		await wait(1100);
		assert.equal(t.rec.continueCalls.length, 1, "the retry must be waiting for continueAgent");
		await t.fire("agent_end", { messages: [okAssistant(t.ctx.model.provider, t.ctx.model.id)] });
		release();
		await wait(30);
		assert.equal(t.rec.sent.length, 0, "a rejected stale continuation must not inject another prompt");
	} finally {
		release();
		await t.fire("session_shutdown");
	}
});

test("successful completion cannot let an old continuation suppress a new task retry", async () => {
	let release: () => void = () => {};
	let started: () => void = () => {};
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	const continuing = new Promise<void>((resolve) => { started = resolve; });
	let first = true;
	const t = setup({
		accounts: {
			...TWO_ACCOUNTS,
			"openai-codex-account-3": { type: "oauth", access: "third-access", refresh: "third-refresh" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		continueBlocks: async () => {
			if (first) {
				first = false;
				started();
				await blocked;
			}
		},
	});
	try {
		await t.fire("before_agent_start", {});
		const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
		await t.fire("message_end", { message: err });
		const pending = t.fire("agent_end", { messages: [err] });
		await continuing;
		await t.fire("agent_end", { messages: [okAssistant(t.ctx.model.provider, t.ctx.model.id)] });
		await t.fire("before_agent_start", {});
		await t.fire("agent_start", {});
		release();
		await pending;
		await finishError(t, t.ctx.model.provider, t.ctx.model.id, "429 rate limit");
		assert.equal(t.rec.continueCalls.length, 2, "the new task must receive its own retry");
	} finally {
		release();
		await t.fire("session_shutdown");
	}
});

for (const outcome of ["resolves", "rejects"] as const) {
	test(`an old continuation that ${outcome} cannot stop a new retry watchdog`, async (context) => {
		let releaseOld: () => void = () => {};
		let releaseNew: () => void = () => {};
		let oldStarted: () => void = () => {};
		let newStarted: () => void = () => {};
		const oldBlocked = new Promise<void>((resolve) => { releaseOld = resolve; });
		const newBlocked = new Promise<void>((resolve) => { releaseNew = resolve; });
		const oldReady = new Promise<void>((resolve) => { oldStarted = resolve; });
		const newReady = new Promise<void>((resolve) => { newStarted = resolve; });
		let first = true;
		const t = setup({
			accounts: {
				...TWO_ACCOUNTS,
				"openai-codex-account-3": { type: "oauth", access: "third-access", refresh: "third-refresh" },
			},
			current: { provider: "anthropic", id: "claude-opus-4-8" },
			config: { stuckWatchdogMs: 1000 },
			continueBlocks: async () => {
				if (first) {
					first = false;
					oldStarted();
					await oldBlocked;
					if (outcome === "rejects") throw new Error("Cannot continue from message role: assistant");
				} else {
					newStarted();
					await newBlocked;
				}
			},
		});
		let oldPending: Promise<unknown> | undefined;
		let newPending: Promise<unknown> | undefined;
		try {
			await t.fire("before_agent_start", {});
			const oldError = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
			await t.fire("message_end", { message: oldError });
			oldPending = t.fire("agent_end", { messages: [oldError] });
			await oldReady;
			await t.fire("agent_end", { messages: [okAssistant(t.ctx.model.provider, t.ctx.model.id)] });
			await t.fire("before_agent_start", {});
			await t.fire("agent_start", {});
			const newError = assistantError(t.ctx.model.provider, t.ctx.model.id, "429 rate limit");
			await t.fire("message_end", { message: newError });
			context.mock.timers.enable({ apis: ["setTimeout"] });
			newPending = t.fire("agent_end", { messages: [newError] });
			await newReady;
			releaseOld();
			await oldPending;
			assert.equal(t.rec.aborts, 0);
			assert.equal(t.rec.sent.length, 0, "the old continuation must not inject a stale prompt");
			context.mock.timers.tick(1000);
			assert.equal(t.rec.aborts, 1, "the newer stalled retry must retain its watchdog");
		} finally {
			releaseOld();
			releaseNew();
			await Promise.all([oldPending, newPending]);
			await t.fire("session_shutdown");
		}
	});
}

test("an un-continuable resume (e.g. tail aborted by the watchdog) recovers by injecting the continuation prompt — never a red error", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
		continueThrows: "Cannot continue from message role: assistant",
	});
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	t.setIdle(true);
	await t.fire("agent_end", { messages: [err] });
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"it tries the seamless resume first",
	);
	assert.ok(
		!t.rec.notifies.some((n) =>
			/could not resume with existing context/i.test(n),
		),
		"the cryptic continue error is never surfaced as a red error",
	);
	assert.equal(
		t.rec.sent.length,
		1,
		"it falls back to injecting the continuation prompt so the work keeps moving by itself",
	);
});

test("a rejected prompt injection remains armed and retries on the selected fallback", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 25 },
		omitContinueAgent: true,
		sendUserMessageRejects: 1,
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.ctx.model.provider, "openai-codex-account-2");
	assert.equal(t.rec.sent.length, 1, "the first injection attempt must reach the host");
	assert.ok(t.readState().pendingFrom, "an asynchronous host rejection must re-arm the continuation");
	await wait(1100);
	assert.equal(t.rec.sent.length, 2, "the selected fallback must retry its continuation");
	assert.equal(t.readState().pendingFrom, undefined);
});

test("host build WITHOUT pi.continueAgent still auto-resumes the failover (inject continuation prompt) instead of dead-ending with a red 'Update @earendil-works/pi-coding-agent' error", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		omitContinueAgent: true,
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	// The account switch itself still happens.
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);
	// There is no pi.continueAgent to call on this host build...
	assert.equal(
		t.rec.continueCalls.length,
		0,
		"there is no continueAgent on this host build",
	);
	// ...so the extension MUST degrade to injecting the continuation prompt so the work resumes by
	// itself on the new account — the exact scenario the user hit (repeated reloads that never continued).
	assert.equal(
		t.rec.sent.length,
		1,
		"it injects the continuation prompt so the session keeps moving without a manual reload",
	);
	// The injection MUST carry deliverAs:"followUp" — without it the host throws "Agent is already
	// processing. Specify streamingBehavior..." when the previous turn is still streaming, which is
	// exactly the race that fires right after a failover switch, and the continuation is silently lost.
	assert.equal(
		t.rec.sent[0].options?.deliverAs,
		"followUp",
		"the continuation must queue as a follow-up so it isn't rejected while the turn is still streaming",
	);
	assert.ok(
		!t.rec.notifies.some((n) => /requires pi\.continueAgent/i.test(n)),
		"the old dead-end 'seamless resume requires pi.continueAgent()' error must be gone",
	);
});

test("a genuinely maxed monthly Codex account is benched for its REAL reset, so failover advances to a healthy Qwen/Alibaba account instead of ping-ponging between spent Codex slots", async () => {
	const now = Date.now();
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "c2",
			refresh: "r2",
			accountId: "codex-2",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c3",
			refresh: "r3",
			accountId: "codex-3",
		},
		alibaba: { type: "api_key", key: "qwen-key" },
	};
	// Both Codex accounts report their PRIMARY (monthly, 30-day) window at 100% with a far-out reset —
	// authoritative "spent" straight from the account's own usage endpoint. The 6h re-probe cap used
	// to keep un-benching them every 6h, so auto-failover ping-ponged account-2 ↔ account-3 forever
	// and NEVER advanced to the healthy Qwen account. It must now bench them for the real reset.
	const monthly = {
		usedPercent: 100,
		resetAt: now + 30 * 24 * 60 * 60 * 1000,
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					primary: monthly,
				},
				"openai-codex-account-3": {
					provider: "openai-codex-account-3",
					family: "codex",
					fetchedAt: now,
					primary: monthly,
				},
			},
			lastSwitches: [],
		},
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"usage limit has been reached",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("alibaba/")),
		`a fresh 100% sibling is known dead, so failover must go directly to healthy Qwen/Alibaba; got ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.startsWith("openai-codex-account-3/")),
		"automatic routing must not spend a user turn re-proving a fresh provider verdict",
	);
	assert.equal(
		t.rec.setModels.filter((m) => m.startsWith("openai-codex-account-2/")).length,
		0,
		"must not ping-pong back onto the Codex slot that already refused",
	);
});

test("a spent account known ONLY from a STALE usage snapshot is still tried when it is a same-family sibling", async () => {
	const now = Date.now();
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "c2",
			refresh: "r2",
			accountId: "codex-2",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c3",
			refresh: "r3",
			accountId: "codex-3",
		},
		alibaba: { type: "api_key", key: "qwen-key" },
	};
	// account-3 is genuinely maxed (primary 100%, reset 14 days out) but its usage snapshot is an
	// HOUR OLD and it has NO recorded cooldown — exactly the state that made real failover land on a
	// dead account: at the instant account-2 errored, account-3 looked "available". A maxed 30-day
	// window cannot have recovered in an hour, so the snapshot is authoritative regardless of age.
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {}, // <- account-3 has NO cooldown recorded
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-3": {
					provider: "openai-codex-account-3",
					family: "codex",
					fetchedAt: now - 60 * 60 * 1000, // STALE (an hour old)
					primary: {
						usedPercent: 100,
						resetAt: now + 14 * 24 * 60 * 60 * 1000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"usage limit has been reached",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("openai-codex-account-3/")),
		`same-family sibling is tried even on a stale 100% forecast; got ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.startsWith("alibaba/")),
		"must not jump family while a Codex sibling has not refused",
	);
});

test("a 100% usage forecast still benches a dead account when failing over FROM another family", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-3": {
				type: "oauth",
				access: "c3",
				refresh: "r3",
				accountId: "codex-3",
			},
			alibaba: { type: "api_key", key: "qwen-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-3": {
					provider: "openai-codex-account-3",
					family: "codex",
					fetchedAt: now - 60 * 60 * 1000,
					primary: {
						usedPercent: 100,
						resetAt: now + 14 * 24 * 60 * 60 * 1000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("alibaba/")),
		`must fail over to the live Qwen account, got ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.startsWith("openai-codex-account-3/")),
		"must NOT land on a spent Codex account when leaving a different family",
	);
});

test("startup capability preflight: a host missing pi.continueAgent is flagged ONCE as an expected fallback (info), not a scary error", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	assert.ok(
		t.rec.notifies.some((n) =>
			/seamless in-place resume .*not available/i.test(n),
		),
		"it states seamless resume is unavailable but failover still switches + auto-continues",
	);
	assert.ok(
		!t.rec.notifies.some((n) =>
			/IMPOSSIBLE|cannot auto-continue|does not expose pi\.setModel/i.test(n),
		),
		"switching and the injection fallback both work, so no error/warning is raised",
	);
});

test("startup capability preflight: a host missing BOTH continueAgent and sendUserMessage warns up front that auto-continue is impossible", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		omitContinueAgent: true,
		omitSendUserMessage: true,
	});
	await t.fire("session_start");
	assert.ok(
		t.rec.notifies.some((n) =>
			/neither pi\.continueAgent.*nor pi\.sendUserMessage|cannot auto-continue/i.test(
				n,
			),
		),
		"the user is warned up front they must re-send the prompt after a switch on this host",
	);
});

test("startup capability preflight: a fully-capable host raises NO capability notice (only the normal 'loaded' line)", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	assert.ok(
		!t.rec.notifies.some((n) =>
			/seamless in-place resume|IMPOSSIBLE|neither pi\.continueAgent|does not expose pi\.setModel/i.test(
				n,
			),
		),
		"nothing is degraded on a normal host, so no capability warning appears",
	);
});

test("session_before_compact: leaves Pi's native compaction alone when the active account is healthy", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		compactionAuth: { ok: true, apiKey: "test-key" },
		compactFn: async () => {
			throw new Error("the extension must not replace native compaction");
		},
	});
	const result = await t.fire("session_before_compact", {
		reason: "threshold",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 1000,
		},
		signal: { aborted: false },
	});
	assert.equal(result, undefined, "healthy account → Pi's native compaction");
	assert.equal(
		t.rec.compactionAuthFor.length,
		0,
		"native compaction owns auth and stream setup on a healthy account",
	);
});

test("session_before_compact: a routed provider gets the full watchdog budget, not one third", async () => {
	const asked: string[] = [];
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		// 55 ms is longer than the old 30 ms (90 / 3), but still within the
		// configured 90 ms allowance for this provider.
		config: { compactionWatchdogMs: 90 },
		compactFn: async (_preparation, model) => {
			asked.push(model.provider);
			await wait(55);
			return COMPACTION_SUMMARY;
		},
	});
	const result = await t.fire("session_before_compact", {
		reason: "threshold",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(result?.compaction?.summary, COMPACTION_SUMMARY.summary);
	assert.deepEqual(asked, ["anthropic"]);
});

test("session_before_compact: a healthy current account is never sent through the fallback watchdog", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { compactionWatchdogMs: 40 },
		compactFn: async () => {
			throw new Error("native compaction must own the healthy path");
		},
	});
	const result = await t.fire("session_before_compact", {
		reason: "manual",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(result, undefined);
	assert.equal(t.rec.compactionAuthFor.length, 0);
});

test("session_before_compact: routes the summary to a healthy account when the active account is cooling", async () => {
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		// The active codex account is itself spent — Pi's default would try to summarize on it.
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		// ok:false stops the handler before the real compact() call (no network in unit tests),
		// while still proving WHICH account it chose to summarize on.
		compactionAuth: { ok: false },
	});
	const result = await t.fire("session_before_compact", {
		reason: "overflow",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.ok(
		t.rec.compactionAuthFor.some((m) => m.startsWith("anthropic/")),
		"compaction is routed to the healthy anthropic account, not the cooling codex one",
	);
	assert.ok(
		!t.rec.compactionAuthFor.some((m) =>
			m.startsWith("openai-codex-account-2/"),
		),
		"the cooling account is never chosen to summarize",
	);
	assert.equal(
		result?.cancel,
		true,
		"auth unavailable → cancel, never Pi default on the spent account",
	);
});

test("session_before_compact: cancels instead of hanging on Pi default when no account is available", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { anthropic: 60 * 60 * 1000 },
	});
	const result = await t.fire("session_before_compact", {
		reason: "overflow",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(
		result?.cancel,
		true,
		"no live account → cancel (Pi default on the spent account is the hang)",
	);
	assert.equal(
		t.rec.compactionAuthFor.length,
		0,
		"no reroute attempted when nothing is healthy",
	);
});

const COMPACTION_SUMMARY = {
	summary: "the conversation so far",
	firstKeptEntryId: "e1",
	tokensBefore: 250000,
};

function hangingCompact(onAbort: () => void) {
	return (
		_preparation: unknown,
		_model: unknown,
		_apiKey: unknown,
		_headers: unknown,
		_instructions: unknown,
		signal?: AbortSignal,
	) =>
		new Promise((_, reject) => {
			const fail = () => {
				onAbort();
				const err = new Error("aborted");
				err.name = "AbortError";
				reject(err);
			};
			if (signal?.aborted) {
				fail();
				return;
			}
			signal?.addEventListener?.("abort", fail, { once: true });
		});
}

test("session_before_compact: returns the summary from a live account", async () => {
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		compactFn: async () => COMPACTION_SUMMARY,
	});
	const result = await t.fire("session_before_compact", {
		reason: "manual",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(result?.compaction?.summary, COMPACTION_SUMMARY.summary);
	assert.ok(
		t.rec.compactionAuthFor.some((m) => m.startsWith("anthropic/")),
		"summary is generated on the live anthropic account",
	);
});

test("session_before_compact: a healthy Cursor account still routes the summary off Cursor", async () => {
	installCursorProvider();
	const asked: string[] = [];
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "c-tok", refresh: "c-ref" },
			"cursor-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "cursor", id: "cursor-grok-4.6" },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { includeCursor: true },
		compactFn: async (_preparation, model) => {
			asked.push((model as { provider: string }).provider);
			return COMPACTION_SUMMARY;
		},
	});
	await t.fire("session_start");
	const result = await t.fire("session_before_compact", {
		reason: "threshold",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(result?.compaction?.summary, COMPACTION_SUMMARY.summary);
	assert.ok(asked.length > 0, "a live non-Cursor account must produce the summary");
	assert.ok(
		!asked.some((provider) => provider === "cursor" || provider.startsWith("cursor-account-")),
		`Cursor must not summarize; asked ${asked.join(", ")}`,
	);
	assert.ok(
		!t.rec.compactionAuthFor.some((model) => model.startsWith("cursor")),
		`must not even ask Cursor for compaction auth; got ${t.rec.compactionAuthFor.join(", ")}`,
	);
	uninstallCursorProvider();
});

test("session_before_compact: Cursor-only session cancels instead of summarizing on Cursor", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "c-tok", refresh: "c-ref" },
		},
		current: { provider: "cursor", id: "cursor-grok-4.6" },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { includeCursor: true },
		compactFn: async () => {
			throw new Error("must not compact on Cursor");
		},
	});
	await t.fire("session_start");
	const result = await t.fire("session_before_compact", {
		reason: "threshold",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(
		result?.cancel,
		true,
		"no non-Cursor account → cancel; Pi native on Cursor is the hang",
	);
	assert.equal(
		t.rec.compactionAuthFor.length,
		0,
		"Cursor must not be asked to summarize",
	);
	uninstallCursorProvider();
});

test("session_before_compact: a timed-out live summary is aborted and cancelled — never handed to the spent account", async () => {
	let aborted = false;
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { compactionWatchdogMs: 40 },
		compactFn: hangingCompact(() => {
			aborted = true;
		}),
	});
	const result = await t.fire("session_before_compact", {
		reason: "manual",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(
		result?.cancel,
		true,
		"timeout cancels instead of falling through to the spent Codex account",
	);
	assert.equal(
		result?.compaction,
		undefined,
		"no fake summary is returned after a timeout",
	);
	assert.equal(aborted, true, "the timed-out compact() call is aborted, not leaked");
	assert.ok(
		t.rec.notifies.some((n) => /cancelled instead of hanging/i.test(n)),
		"the user is told the spinner will stop, not that Pi default will take over",
	);
});

test("session_before_compact: Escape cancels immediately instead of starting Pi default on the spent account", async () => {
	const signal = new AbortController();
	signal.abort();
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		compactFn: async () => {
			throw new Error("compact must not run after abort");
		},
	});
	const result = await t.fire("session_before_compact", {
		reason: "manual",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: signal.signal,
	});
	assert.equal(result?.cancel, true);
	assert.equal(
		t.rec.compactionAuthFor.length,
		0,
		"an already-aborted compact never resolves auth or starts a summary",
	);
});

test("session_before_compact: a timeout on the first live account tries the next one", async () => {
	const tried: string[] = [];
	let abortedFirst = false;
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"anthropic-account-2": {
				type: "oauth",
				access: "a-tok-2",
				refresh: "a-ref-2",
			},
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { compactionWatchdogMs: 40 },
		compactFn: (preparation, model, apiKey, headers, instructions, signal) => {
			tried.push(model.provider);
			if (model.provider === "anthropic") {
				return hangingCompact(() => {
					abortedFirst = true;
				})(
					preparation,
					model,
					apiKey,
					headers,
					instructions,
					signal,
				);
			}
			return Promise.resolve(COMPACTION_SUMMARY);
		},
	});
	const result = await t.fire("session_before_compact", {
		reason: "overflow",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.ok(tried.includes("anthropic"), "the first live account is tried");
	assert.equal(abortedFirst, true, "the timed-out first attempt is aborted");
	assert.ok(
		tried.includes("anthropic-account-2"),
		`the next live account is tried after the timeout; got: ${tried.join(", ")}`,
	);
	assert.equal(result?.compaction?.summary, COMPACTION_SUMMARY.summary);
});

test("the wait-for-idle before a resume is bounded — never an infinite busy-loop", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
		config: { resumeIdleTimeoutMs: 50 },
	});
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	// Deliberately keep the session non-idle so the resume's wait MUST time out instead of
	// spinning forever, then return without ever calling continueAgent.
	await t.fire("agent_end", { messages: [err] });
	assert.equal(
		t.rec.continueCalls.length,
		0,
		"must not call continueAgent while the prior turn never goes idle",
	);
	assert.ok(
		t.rec.notifies.some((n) => /did not go idle/i.test(n)),
		"the bounded wait surfaces a clear, recoverable notice",
	);
});

test("a 'still busy' auto-retry resumes the SAME model — it never downgrades gpt-5.5 to gpt-5.4 on the same account", async () => {
	// Reproduces the reported log: "openai-codex-account-4/gpt-5.5 → openai-codex-account-4/gpt-5.4
	// (previous turn was still busy; auto-retry)". A busy-retry is a TIMING issue, not a model
	// failure — the same account's quota is shared, so dropping to gpt-5.4 escapes nothing and
	// only downgrades. The resume must keep gpt-5.5.
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
		config: {
			resumeIdleTimeoutMs: 40,
			pendingPollMs: 40,
			cooldownMs: 40,
			autoContinue: true,
		},
	});
	// anthropic hits a limit and we switch to the codex account on gpt-5.5. The prior turn never
	// goes idle in time, so a "still busy" auto-retry is armed for openai-codex-account-2/gpt-5.5.
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	assert.deepEqual(
		t.rec.setModels,
		["openai-codex-account-2/gpt-5.5"],
		"the switch lands on the newest model",
	);
	// Keep the session non-idle so the resume's bounded wait times out and arms a busy auto-retry.
	await t.fire("agent_end", { messages: [err] });
	assert.ok(
		/still busy/i.test(t.readState().pendingReason ?? ""),
		"a busy auto-retry must be armed (not a model failure)",
	);
	// The turn frees up; let the auto-resume wake fire.
	t.setIdle(true);
	await wait(250);
	assert.ok(
		!t.rec.setModels.some((m) => m.endsWith("/gpt-5.4")),
		`busy-retry must NEVER downgrade to gpt-5.4; got: ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		t.rec.continueCalls.length >= 1,
		"the work resumes on the same model",
	);
	assert.equal(
		t.ctx.model.id,
		"gpt-5.5",
		"the resumed model is still the latest, gpt-5.5",
	);
	await t.fire("session_shutdown");
});

test("a silent resumed turn is AUTO-cancelled and auto-resume armed — no manual prompt needed (active watchdog)", async () => {
	let release: () => void = () => {};
	const blocked = new Promise<void>((res) => {
		release = res;
	});
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
		config: { stuckWatchdogMs: 40 },
		continueBlocks: () => blocked,
	});
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	t.setIdle(true);
	// continueAgent blocks (simulating a wedged provider/compaction). Do not await agent_end yet.
	const pending = t.fire("agent_end", { messages: [err] });
	await wait(120); // let the 40ms watchdog fire with no progress events
	assert.ok(
		t.rec.aborts >= 1,
		"the watchdog ACTIVELY cancels the wedged turn — it does not just warn and wait",
	);
	assert.ok(
		t.rec.notifies.some((n) => /resume automatically|auto-cancel/i.test(n)),
		"the user is told it will continue by itself",
	);
	release();
	await pending;
	// The watchdog abort surfaces as an aborted agent_end; that must ARM auto-resume, not stop.
	await t.fire("agent_end", {
		messages: [{ role: "assistant", stopReason: "aborted" }],
	});
	const state = t.readState();
	assert.ok(
		state.pendingFrom || state.pendingReason,
		"auto-resume is armed to continue the work when an account frees up",
	);
	await t.fire("session_shutdown");
});

test("the watchdog never aborts a resumed turn while a tool (build/test) is running", async () => {
	let release: () => void = () => {};
	const blocked = new Promise<void>((res) => {
		release = res;
	});
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
		config: { stuckWatchdogMs: 40 },
		continueBlocks: () => blocked,
	});
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	t.setIdle(true);
	const pending = t.fire("agent_end", { messages: [err] });
	// A long, silent tool (e.g. an xcodebuild) is executing — silence is expected, not a wedge.
	await t.fire("tool_execution_start", {});
	await wait(120); // the watchdog window elapses, but a tool is in flight
	assert.equal(
		t.rec.aborts,
		0,
		"a running build/test command must never be killed as 'stuck'",
	);
	await t.fire("tool_execution_end", {});
	release();
	await pending;
	await t.fire("session_shutdown");
});

// ---------------------------------------------------------------------------
// v1.13.0 circuit breaker: repeated recovery failures drop to safe advisory mode
// ---------------------------------------------------------------------------

test("after repeated resume failures the breaker opens and auto-continue stops (advisory mode)", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
	};
	// Every continueAgent attempt throws a hard (non-continuable, non-abort) error → each is a
	// recovery failure. After 3 in a row the breaker must trip and stop auto-continuing.
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		continueThrows: "network exploded mid-resume",
	});
	for (let i = 0; i < 3; i++) {
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	}
	assert.ok(
		t.rec.notifies.some((n) => /safe mode|auto-continue/i.test(n)),
		"the breaker announces it has dropped to advisory mode",
	);
	const continueCallsAtTrip = t.rec.continueCalls.length;
	// A further limit error must NOT trigger another auto-resume while the breaker is open.
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(
		t.rec.continueCalls.length,
		continueCallsAtTrip,
		"while the breaker is open, no more auto-resume attempts are made (no worse than manual)",
	);
});

test("the breaker resets on a genuine new user prompt so auto-continue is restored", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		continueThrows: "network exploded mid-resume",
	});
	for (let i = 0; i < 3; i++) {
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	}
	// A real user message is a clean slate — it must clear the failure streak.
	await t.input("ok continue please");
	const status = await t.command("status");
	void status;
	assert.ok(
		t.rec.notifies.some((n) => /Auto-continue breaker: closed/i.test(n)),
		"a fresh user prompt closes the breaker and re-enables auto-continue",
	);
});

// ---------------------------------------------------------------------------
// v1.12.0 crash isolation: no handler/timer fault can crash Pi or freeze a turn
// ---------------------------------------------------------------------------

function faultyAssistantMessage() {
	return {
		role: "assistant",
		stopReason: "error",
		// Any property access throws — a stand-in for ANY unexpected internal fault
		// (a host payload shape change, a formatter edge case, a null deref, …).
		get errorMessage(): string {
			throw new Error("synthetic internal fault");
		},
	};
}

test("an unexpected internal fault in an event handler is contained, not propagated to the host", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	// Must resolve cleanly — the extension must never throw out into Pi.
	await t.fire("message_end", { message: faultyAssistantMessage() });
	assert.ok(
		t.rec.notifies.some((n) => /recovered from an internal error/i.test(n)),
		"the fault is reported once and swallowed",
	);
});

test("repeated identical internal faults are reported once, not spammed", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("message_end", { message: faultyAssistantMessage() });
	await t.fire("message_end", { message: faultyAssistantMessage() });
	await t.fire("message_end", { message: faultyAssistantMessage() });
	const recovered = t.rec.notifies.filter((n) =>
		/recovered from an internal error/i.test(n),
	);
	assert.equal(
		recovered.length,
		1,
		"identical faults are deduped within the window (no notification storm)",
	);
});

test("a quota error on the ACTIVE unmanaged provider (e.g. plain openai API) still fails over to a managed account", async () => {
	const t = setup({
		// The user is actively working on a plain `openai` API model (not managed by the extension).
		current: { provider: "openai", id: "gpt-5.5" },
	});
	await finishError(
		t,
		"openai",
		"gpt-5.5",
		"You exceeded your current quota, please check your plan and billing details. insufficient_quota",
	);
	assert.ok(
		t.rec.setModels.length > 0,
		`must rescue the task by switching to a managed account, got: ${t.rec.setModels.join(", ") || "none"}`,
	);
});

const EXTERNAL_CLAUDE_MODEL = { provider: "claude-code", id: "claude-opus-4-8" };
const EXTERNAL_CLAUDE_429 = "Incomplete Claude Code upstream response (status 429, capture incomplete, upstream said: This request would exceed your account's rate limit. Please try again later.)";

function externalClaudeSetup(config: Record<string, unknown> = {}) {
	return setup({
		current: EXTERNAL_CLAUDE_MODEL,
		accounts: {
			anthropic: { type: "oauth", access: "a-fixture", refresh: "a-refresh" },
			"claude-code": { type: "oauth", access: "c-fixture", refresh: "c-refresh" },
		},
		hostModelsByProvider: { "claude-code": [EXTERNAL_CLAUDE_MODEL.id] },
		config: { childProxy: false, autoContinue: false, ...config },
	});
}

for (const [label, error] of [["with a body", EXTERNAL_CLAUDE_429], ["without a body", "429 status code (no body)"]]) {
	test(`unmanaged 429 ${label} fails over for the task and retries the selected model on the next prompt`, async () => {
		const t = externalClaudeSetup();
		t.ctx.sessionManager = { getBranch: () => [] };
		try {
			await t.fire("session_start");
			await t.input("first prompt");
			await t.fire("before_agent_start");
			await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, error);
			assert.equal(t.ctx.model.provider, "anthropic");
			assert.equal(t.readState().exhaustedUntilByProvider?.[EXTERNAL_CLAUDE_MODEL.provider], undefined);
			await t.input("prompt five seconds later");
			await t.fire("before_agent_start", { messageType: "user" });
			assert.equal(t.ctx.model.provider, "anthropic", "a fresh prompt cannot cut the refusal's deadline short");
			const realNow = Date.now;
			try {
				Date.now = () => realNow() + 61_000;
				await t.input("next prompt after the deadline");
				assert.deepEqual(t.ctx.model, EXTERNAL_CLAUDE_MODEL, "restore before the host validates the route");
				await t.fire("before_agent_start", { messageType: "user" });
				assert.deepEqual(t.ctx.model, EXTERNAL_CLAUDE_MODEL);
			} finally { Date.now = realNow; }
		} finally { await t.fire("session_shutdown"); }
	});
}

test("unmanaged 429 Retry-After defers the selected model and explains the preflight skip", async () => {
	const t = externalClaudeSetup();
	try {
		const beforeResponse = Date.now();
		await t.fire("after_provider_response", { status: 429, headers: { "Retry-After": "120" } });
		const afterResponse = Date.now();
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, "Upstream refused request");
		assert.equal(t.ctx.model.provider, "anthropic");
		assert.equal(t.readState().exhaustedUntilByProvider?.[EXTERNAL_CLAUDE_MODEL.provider], undefined);
		const beforePreflight = t.rec.notifies.length;
		await t.input("next prompt before Retry-After expires");
		await t.fire("before_agent_start");
		assert.equal(t.ctx.model.provider, "anthropic");
		const notices = t.rec.notifies.slice(beforePreflight).join("\n");
		assert.match(notices, /claude-code.*rate or quota limit.*\/multi-account reset claude-code/i);
		assert.ok(afterResponse - beforeResponse < 60_000);
		assert.match(notices, /expires at \S.* \(in ~2m\)/, notices);
		assert.doesNotMatch(notices, /\d{4}-\d\d-\d\dT/, "expiry is shown in local time, not raw ISO");
		await t.command("reset claude-code");
		await t.input("try again after reset");
		await t.fire("before_agent_start");
		assert.deepEqual(t.ctx.model, EXTERNAL_CLAUDE_MODEL);
	} finally { await t.fire("session_shutdown"); }
});

test("an opaque error cannot borrow a structured 429 from another model or a prior response", async () => {
	const t = externalClaudeSetup();
	try {
		const rateLimit = { status: 429, headers: { "Retry-After": "120" } };
		await t.fire("after_provider_response", rateLimit);
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, "claude-sonnet-4-6", "Upstream refused request");
		assert.deepEqual(t.rec.setModels, []);
		await t.fire("after_provider_response", rateLimit);
		await t.fire("after_provider_response", { status: 500, headers: {} });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, "Stream ended unexpectedly");
		assert.deepEqual(t.rec.setModels, []);
		await t.fire("after_provider_response", rateLimit);
		t.beforeReq({}); // The next request failed before receiving any response headers.
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, "Connection ended unexpectedly");
		assert.deepEqual(t.rec.setModels, []);
	} finally { await t.fire("session_shutdown"); }
});

test("unmanaged Retry-After blocks a new dispatch if no fallback is ready", async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	try {
		await t.fire("after_provider_response", { status: 429, headers: { "Retry-After": "120" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		const since = t.rec.notifies.length;
		const editor: string[] = [];
		t.ctx.ui.setEditorText = (text: string) => { editor.push(text); };
		assert.deepEqual(await t.input("should not dispatch"), { action: "handled" });
		const notices = t.rec.notifies.slice(since).join("\n");
		assert.match(notices, /claude-code.*rate or quota limit.*expires at.*\/multi-account reset claude-code/i);
		assert.match(notices, /prompt was not sent.*Retry-After.*expires at.*back in the editor/i);
		assert.deepEqual(editor, ["should not dispatch"], "the held prompt is handed back, not dropped");
		assert.doesNotMatch(notices, /resume automatically/i);
		await t.command("reset claude-code");
		assert.deepEqual(await t.input("retry now"), { action: "continue" });
	} finally { await t.fire("session_shutdown"); }
});

function withClock<T>(offsetMs: number, run: () => Promise<T>): Promise<T> {
	const realNow = Date.now;
	Date.now = () => realNow() + offsetMs;
	return run().finally(() => { Date.now = realNow; });
}

const IN_FLIGHT_402 = '402: {"message":"Insufficient in-flight budget","code":402,"metadata":{"reason":"in_flight_budget_exhausted"}}';

test("an unmanaged 429 without Retry-After keeps a fixed 60 s deadline from the refusal", async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	try {
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		// A fresh prompt five seconds later neither shortens nor restarts the deadline.
		const editor: string[] = [];
		t.ctx.ui.setEditorText = (text: string) => { editor.push(text); };
		t.ctx.ui.getEditorText = () => "";
		assert.deepEqual(await withClock(5_000, () => t.input("five seconds later")), { action: "handled" });
		assert.deepEqual(editor, ["five seconds later"]);
		assert.deepEqual(await withClock(30_000, () => t.input("thirty seconds later")), { action: "handled" });
		// The deadline belongs to the refusal, not to the last prompt: at +60 s it is over.
		assert.deepEqual(await withClock(60_500, () => t.input("after the deadline")), { action: "continue" });
		assert.equal(t.readState().exhaustedUntilByProvider?.[EXTERNAL_CLAUDE_MODEL.provider], undefined);
	} finally { await t.fire("session_shutdown"); }
});

test("a 12 h Retry-After is honoured in full for the session, not capped at 6 h", async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	try {
		await t.fire("after_provider_response", { status: 429, headers: { "retry-after": "43200" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		assert.equal(t.readState().exhaustedUntilByProvider?.[EXTERNAL_CLAUDE_MODEL.provider], undefined, "nothing is persisted");
		assert.deepEqual(await withClock(7 * 60 * 60_000, () => t.input("seven hours later")), { action: "handled" });
		assert.match(t.rec.notifies.at(-1) ?? "", /Retry-After.*\(in ~5h/);
		assert.deepEqual(await withClock(12 * 60 * 60_000 + 1_000, () => t.input("after twelve hours")), { action: "continue" });
	} finally { await t.fire("session_shutdown"); }
});

test("a 12 h Retry-After keeps using a healthy fallback at hour seven and returns after hour twelve", async () => {
	const t = externalClaudeSetup();
	t.ctx.sessionManager = { getBranch: () => [] };
	try {
		await t.fire("session_start");
		await t.fire("after_provider_response", { status: 429, headers: { "retry-after": "43200" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		assert.equal(t.ctx.model.provider, "anthropic");
		assert.equal(t.readState().exhaustedUntilByProvider?.[EXTERNAL_CLAUDE_MODEL.provider], undefined, "nothing is persisted");
		await withClock(7 * 60 * 60_000, async () => {
			assert.deepEqual(await t.input("seven hours later"), { action: "continue" });
			await t.fire("before_agent_start", { messageType: "user" });
			assert.equal(t.ctx.model.provider, "anthropic", "fallback stays active while the 12 h Retry-After holds");
		});
		await withClock(12 * 60 * 60_000 + 1_000, async () => {
			assert.deepEqual(await t.input("after twelve hours"), { action: "continue" });
			assert.deepEqual(t.ctx.model, EXTERNAL_CLAUDE_MODEL, "original provider becomes eligible once 12 h expires");
		});
	} finally { await t.fire("session_shutdown"); }
});

test("a waiting provider with no ready fallback blocks preflight after the fallback also refuses", async () => {
	// Reviewer scenario: claude-code 429 Retry-After 120 moves the task to Anthropic, then
	// Anthropic refuses too. The next prompt must not be sent anywhere until a route is ready.
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: ["anthropic", EXTERNAL_CLAUDE_MODEL.provider] });
	try {
		await t.fire("after_provider_response", { status: 429, headers: { "Retry-After": "120" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		assert.equal(t.ctx.model.provider, "anthropic");
		await t.fire("after_provider_response", { status: 429, headers: { "Retry-After": "120" } });
		await finishError(t, "anthropic", t.ctx.model.id, "429 rate_limit_error: This request would exceed your account's rate limit");
		const editor: string[] = [];
		t.ctx.ui.setEditorText = (text: string) => { editor.push(text); };
		t.ctx.ui.getEditorText = () => "";
		assert.deepEqual(await t.input("blocked prompt"), { action: "handled" });
		assert.deepEqual(editor, ["blocked prompt"], "held prompt text is returned to the editor");
		assert.match(t.rec.notifies.at(-1) ?? "", /prompt was not sent because (claude-code|anthropic)/);
	} finally { await t.fire("session_shutdown"); }
});

test("the wait gate keeps a newer editor draft and blocks everything that reaches the input hook", async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	t.pi.getCommands = () => [{ name: "review", source: "prompt" }, { name: "skill:audit", source: "skill" },
		{ name: "multi-account", source: "extension" }];
	try {
		await t.fire("after_provider_response", { status: 429, headers: { "Retry-After": "120" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		const editor: string[] = [];
		t.ctx.ui.setEditorText = (text: string) => { editor.push(text); };
		t.ctx.ui.getEditorText = () => "another draft the user started";
		assert.deepEqual(await t.input("held prompt"), { action: "handled" });
		assert.deepEqual(editor, [], "an existing draft is never clobbered");
		assert.match(t.rec.notifies.at(-1) ?? "", /already had a draft/);
		assert.deepEqual(await t.input("/review this file"), { action: "handled" });
		assert.deepEqual(await t.input("/skill:audit"), { action: "handled" });
		// Pi runs a real registered command before `input`, and the TUI editor runs /model and !ls
		// before prompt(). If such text reaches this hook, Pi is about to send it to a model.
		assert.deepEqual(await t.input("/multi-account status"), { action: "handled" });
		assert.deepEqual(await t.input("/model"), { action: "handled" });
		assert.deepEqual(await t.input("!ls"), { action: "handled" });
	} finally { await t.fire("session_shutdown"); }
});

test("a busy session cannot queue a prompt past the wait gate", async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	try {
		await t.fire("after_provider_response", { status: 429, headers: { "Retry-After": "120" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		t.setIdle(false);
		const sentBefore = t.rec.sent.length;
		assert.deepEqual(await t.input("while busy"), { action: "handled" });
		assert.equal(t.rec.sent.length, sentBefore, "no follow-up copy is queued as an extension message");
	} finally { await t.fire("session_shutdown"); }
});

for (const mode of ["print", "json"]) test(`headless ${mode} mode rejects a waiting prompt visibly on stderr without touching the exit status`, async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	const writes: string[] = [];
	const realWrite = process.stderr.write;
	const realExit = process.exitCode;
	try {
		await t.fire("after_provider_response", { status: 429, headers: { "Retry-After": "120" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		t.ctx.mode = mode;
		t.ctx.hasUI = false;
		const notices = t.rec.notifies.length;
		process.exitCode = undefined;
		process.stderr.write = ((chunk: any) => { writes.push(String(chunk)); return true; }) as any;
		assert.deepEqual(await t.input("headless prompt text"), { action: "handled" });
		process.stderr.write = realWrite;
		assert.match(writes.join(""), /prompt was not sent because claude-code/);
		assert.doesNotMatch(writes.join(""), /headless prompt text/, "the prompt itself is never echoed");
		// pi -p and an SDK host binding print mode without a UI are indistinguishable here.
		assert.equal(process.exitCode, undefined, "the exit status is left to the host");
		assert.ok(!t.rec.notifies.slice(notices).some(n => /prompt was not sent/.test(n)),
			"the rejection cannot depend on a no-op UI notify");
		assert.doesNotMatch(readFileSync(DEBUG_LOG, "utf8"), /headless prompt text/);
	} finally {
		process.stderr.write = realWrite;
		process.exitCode = realExit;
		await t.fire("session_shutdown");
	}
});

test("RPC mode notifies and does not try to restore a client-side draft", async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	try {
		await t.fire("after_provider_response", { status: 429, headers: { "Retry-After": "120" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		t.ctx.mode = "rpc";
		t.ctx.hasUI = true;
		const editor: string[] = [];
		t.ctx.ui.setEditorText = (text: string) => { editor.push(text); };
		t.ctx.ui.getEditorText = () => "";
		assert.deepEqual(await t.input("rpc prompt"), { action: "handled" });
		assert.deepEqual(editor, []);
		assert.match(t.rec.notifies.at(-1) ?? "", /prompt was not sent.*Send it again after that time/);
	} finally { await t.fire("session_shutdown"); }
});

test("an OpenRouter credit-limit 402 keeps its persisted cooldown across a restart", async () => {
	const accounts = { anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
		openrouter: { type: "api_key", key: "or-key" } };
	const first = setup({ accounts, current: { provider: "openrouter", id: "ai21/jamba-large-1.7" }, config: { autoContinue: false } });
	await first.fire("session_start");
	await finishError(first, "openrouter", "ai21/jamba-large-1.7", OPENROUTER_402);
	const until = first.readState().exhaustedUntilByProvider?.openrouter ?? 0;
	assert.ok(until > Date.now() + 60 * 60_000);
	await first.fire("session_shutdown");
	const second = setup({ accounts, current: { provider: "openrouter", id: "ai21/jamba-large-1.7" },
		seedState: first.readState(), preserveConfig: true });
	try {
		await second.fire("session_start");
		assert.equal(second.readState().exhaustedUntilByProvider?.openrouter, until);
		assert.notEqual(second.ctx.model.provider, "openrouter", "the restarted session still skips it");
	} finally { await second.fire("session_shutdown"); }
});

test("an OpenRouter in-flight 402 without a usable Retry-After records nothing and arms no wake", async () => {
	const t = setup({ accounts: { ...TWO_ACCOUNTS, openrouter: { type: "api_key", key: "or-key" } },
		current: { provider: "openrouter", id: "ai21/jamba-large-1.7" } });
	try {
		await t.fire("session_start");
		await finishError(t, "openrouter", "ai21/jamba-large-1.7", IN_FLIGHT_402);
		const state = t.readState();
		assert.equal(state.exhaustedUntilByProvider?.openrouter, undefined);
		assert.equal(state.pendingFrom, undefined, "no invented deadline, no blind wake");
		assert.deepEqual(t.rec.setModels, [], "a positive balance is not a reason to leave the route");
		assert.match(t.rec.notifies.at(-1) ?? "", /in-flight budget.*did not send a usable Retry-After/);
	} finally { await t.fire("session_shutdown"); }
});

test("a stale 429 Retry-After cannot be borrowed by an in-flight 402", async () => {
	const t = setup({ accounts: { ...TWO_ACCOUNTS, openrouter: { type: "api_key", key: "or-key" } },
		current: { provider: "openrouter", id: "ai21/jamba-large-1.7" } });
	try {
		await t.fire("session_start");
		await t.fire("after_provider_response", { status: 429, headers: { "retry-after": "5" } });
		await finishError(t, "openrouter", "ai21/jamba-large-1.7", IN_FLIGHT_402);
		assert.equal(t.readState().pendingFrom, undefined);
	} finally { await t.fire("session_shutdown"); }
});

function inFlightSetup(config: Record<string, unknown> = {}, extra: Partial<Parameters<typeof setup>[0]> = {}) {
	const model = { provider: "openrouter", id: "ai21/jamba-large-1.7" };
	const t = setup({ accounts: { ...TWO_ACCOUNTS, openrouter: { type: "api_key", key: "or-key" } },
		current: model, config: { transientCooldownMs: 25, pendingPollMs: 25, ...config }, ...extra });
	let nextId = 0;
	// Pi's SessionManager wraps each message in an entry with its own id; the message object is the same.
	const branch: any[] = [{ type: "message", id: `e${nextId++}`, message: { role: "user" } }];
	const append = (message: any) => { branch.push({ type: "message", id: `e${nextId++}`, message }); };
	t.ctx.sessionManager = { getBranch: () => branch };
	const fail = async () => {
		await t.fire("after_provider_response", { status: 402, headers: { "retry-after": "1" } });
		const message = assistantError(model.provider, model.id, IN_FLIGHT_402);
		await t.fire("message_end", { message });
		append(message);
		t.setIdle(true);
		await t.fire("agent_end", { messages: [message] });
		return message;
	};
	return { t, model, branch, append, fail, resumed: () => t.rec.continueCalls.length + t.rec.sent.length };
}

for (const answered of [false, true]) test(`an in-flight 402 with Retry-After retries the same route only if the task is ${answered ? "already answered" : "still unanswered"}`, async () => {
	const { t, model, branch, fail, resumed } = inFlightSetup();
	try {
		await t.fire("session_start");
		await fail();
		assert.equal(t.readState().pendingFrom, undefined, "the session-local retry marker is never persisted");
		assert.equal(t.readState().exhaustedUntilByProvider?.openrouter, undefined);
		if (answered) branch.push({ type: "message", id: "answer", message: { role: "assistant", stopReason: "stop" } });
		await wait(1_400);
		if (answered) assert.equal(resumed(), 0, "an answered task is never replayed");
		else assert.ok(resumed() > 0, "the unanswered task is retried at the server's deadline");
		assert.deepEqual(t.rec.setModels.filter(target => !target.startsWith(`${model.provider}/`)), []);
	} finally { await t.fire("session_shutdown"); }
});

test("an in-flight 402 retry fails closed when the host has no session branch", async () => {
	const { t, fail, resumed } = inFlightSetup();
	t.ctx.sessionManager = undefined;
	try {
		await t.fire("session_start");
		await fail().catch(() => {});
		assert.match(t.rec.notifies.at(-1) ?? "", /cannot show whether the task was answered/);
		await wait(1_300);
		assert.equal(resumed(), 0);
		assert.equal(t.readState().pendingFrom, undefined);
	} finally { await t.fire("session_shutdown"); }
});

test("an in-flight 402 retry fails closed when the branch API disappears or no longer ends at the failed turn", async () => {
	for (const mutate of ["drop-api", "other-error", "throws"] as const) {
		const { t, branch, fail, resumed } = inFlightSetup();
		try {
			await t.fire("session_start");
			await fail();
			if (mutate === "drop-api") t.ctx.sessionManager = {};
			else if (mutate === "throws") t.ctx.sessionManager = { getBranch: () => { throw new Error("gone"); } };
			else branch.push({ type: "message", id: "later", message: { role: "assistant", stopReason: "error",
				provider: "openrouter", model: "ai21/jamba-large-1.7", timestamp: -1 } });
			await wait(1_300);
			assert.equal(resumed(), 0, `${mutate}: no dispatch without the exact failed turn`);
		} finally { await t.fire("session_shutdown"); }
	}
});

test("an in-flight 402 retry answered during the model switch does not dispatch or re-arm", async () => {
	const { t, branch, fail, resumed } = inFlightSetup();
	try {
		await t.fire("session_start");
		await fail();
		// The wake moves back to the failed route. Meanwhile another route answers the task.
		t.setCurrent("anthropic", "claude-opus-4-8");
		const realSetModel = t.pi.setModel;
		t.pi.setModel = async (model: any) => {
			branch.push({ type: "message", id: "answer", message: { role: "assistant", stopReason: "stop" } });
			return realSetModel(model);
		};
		await wait(1_400);
		assert.equal(resumed(), 0, "no dispatch after the answer");
		assert.equal(t.readState().pendingFrom, undefined, "no guard-less marker is re-armed");
		await wait(200);
		assert.equal(resumed(), 0);
	} finally { await t.fire("session_shutdown"); }
});

test("an in-flight 402 retry fails closed when another branch entry collides with the failed turn", async () => {
	for (const collision of ["copy-of-turn", "same-object-new-entry"] as const) {
		const { t, branch, fail, resumed } = inFlightSetup();
		try {
			await t.fire("session_start");
			const failed = await fail();
			// A different turn with the same provider, model and timestamp (a fork, an import, a
			// restored copy), or the same object re-appended under another entry id.
			const last = branch.pop();
			if (collision === "copy-of-turn") branch.push({ type: "message", id: "copy", message: { ...failed } }, last);
			else branch.push({ type: "message", id: "other-entry", message: failed });
			await wait(1_300);
			assert.equal(resumed(), 0, `${collision}: an ambiguous binding never dispatches`);
			assert.equal(t.readState().pendingFrom, undefined);
		} finally { await t.fire("session_shutdown"); }
	}
});

test("an in-flight 402 retry never injects a prompt when continueAgent rejects, even if the task was answered meanwhile", async () => {
	for (const message of ["Cannot continue from message role: assistant", "host refused"]) {
		let branchRef: any[] = [];
		const { t, branch, fail } = inFlightSetup({}, { continueThrows: message });
		branchRef = branch;
		const realContinue = t.pi.continueAgent;
		t.pi.continueAgent = async (options: any) => {
			// Another route answers while the host is refusing to continue.
			branchRef.push({ type: "message", id: "answer", message: { role: "assistant", stopReason: "stop" } });
			return realContinue(options);
		};
		try {
			await t.fire("session_start");
			await fail();
			await wait(1_400);
			assert.equal(t.rec.continueCalls.length, 1, `${message}: one continue attempt`);
			assert.equal(t.rec.sent.length, 0, `${message}: no continuation prompt is injected`);
			assert.equal(t.readState().pendingFrom, undefined, `${message}: nothing re-armed`);
			assert.match(t.rec.notifies.join("\n"), /could not continue the refused turn, so nothing was sent/);
			await wait(200);
			assert.equal(t.rec.continueCalls.length + t.rec.sent.length, 1);
		} finally { await t.fire("session_shutdown"); }
	}
});

test("an in-flight 402 retry does not dispatch when the host cannot select the exact failed route", async () => {
	for (const failure of ["returns-false", "selects-other"] as const) {
		const { t, fail, resumed } = inFlightSetup({}, failure === "returns-false"
			? { setModelFailures: ["openrouter/ai21/jamba-large-1.7"] } : {});
		try {
			await t.fire("session_start");
			await fail();
			t.setCurrent("anthropic", "claude-opus-4-8");
			if (failure === "selects-other") t.pi.setModel = async () => true; // reports success, changes nothing
			await wait(1_400);
			assert.equal(resumed(), 0, `${failure}: nothing is sent on another route`);
			assert.equal(t.ctx.model.provider, "anthropic");
			assert.match(t.rec.notifies.at(-1) ?? "", /could not switch back to openrouter.*nothing was sent/);
			assert.equal(t.readState().pendingFrom, undefined);
		} finally { await t.fire("session_shutdown"); }
	}
});

test("an in-flight 402 deadline gates a new prompt even with auto-continue off", async () => {
	const { t, fail } = inFlightSetup({ autoContinue: false, autoDiscover: false, fallbacks: ["openrouter"] });
	t.ctx.ui.setEditorText = () => {};
	t.ctx.ui.getEditorText = () => "";
	try {
		await t.fire("session_start");
		await fail();
		assert.match(t.rec.notifies.at(-1) ?? "", /automatic retry is disabled/);
		assert.deepEqual(await t.input("during the 402 wait"), { action: "handled" });
		assert.match(t.rec.notifies.at(-1) ?? "", /prompt was not sent because openrouter.*Retry-After/);
		assert.deepEqual(await withClock(1_500, () => t.input("after the 402 wait")), { action: "continue" });
		assert.equal(t.readState().exhaustedUntilByProvider?.openrouter, undefined, "still nothing persisted");
	} finally { await t.fire("session_shutdown"); }
});

test("a cached 402 Retry-After cannot set the deadline of an explicit final 429", async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	try {
		await t.fire("after_provider_response", { status: 402, headers: { "retry-after": "3600" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id,
			"429 rate_limit_error: This request would exceed your account's rate limit");
		t.ctx.ui.setEditorText = () => {};
		t.ctx.ui.getEditorText = () => "";
		assert.deepEqual(await withClock(5_000, () => t.input("inside the default window")), { action: "handled" });
		assert.doesNotMatch(t.rec.notifies.at(-1) ?? "", /Retry-After/, "the 402 hint is not attributed to the 429");
		assert.deepEqual(await withClock(61_000, () => t.input("after the default window")), { action: "continue" });
	} finally { await t.fire("session_shutdown"); }
});

for (const [label, finalError] of [
	["HTTP 429 Too Many Requests", "HTTP 429 Too Many Requests"],
	["status 429", "Request failed with status code 429"],
	["503 Service Unavailable", "503 Service Unavailable"],
	["HTTP 503 Service Unavailable", "HTTP 503 Service Unavailable"],
] as const) test(`a cached 402 is discarded before classification when the final error is ${label}`, async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	try {
		await t.fire("after_provider_response", { status: 402, headers: { "retry-after": "3600" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, finalError);
		const log = readFileSync(DEBUG_LOG, "utf8");
		assert.match(log, /cached_response_discarded/);
		const classified = [...log.matchAll(/"assistant_error".*?"classified":"(\w+)"/g)].at(-1)?.[1];
		const transient = finalError.includes("503");
		assert.equal(classified, transient ? "transient" : "limit", "the cached 402 does not decide the class");
		t.ctx.ui.setEditorText = () => {};
		t.ctx.ui.getEditorText = () => "";
		if (transient) {
			assert.deepEqual(await withClock(5_000, () => t.input("after a 503")), { action: "continue" },
				"a 503 sets no 402 deadline");
		} else {
			assert.deepEqual(await withClock(5_000, () => t.input("inside the default window")), { action: "handled" });
			assert.doesNotMatch(t.rec.notifies.at(-1) ?? "", /Retry-After/);
			assert.deepEqual(await withClock(61_000, () => t.input("after the default window")), { action: "continue" });
		}
	} finally { await t.fire("session_shutdown"); }
});

test("a cached 429 Retry-After cannot set the deadline of a 402 in-flight refusal", async () => {
	const { t } = inFlightSetup({ autoContinue: false, autoDiscover: false, fallbacks: ["openrouter"] });
	try {
		await t.fire("session_start");
		await t.fire("after_provider_response", { status: 429, headers: { "retry-after": "3600" } });
		await finishError(t, "openrouter", "ai21/jamba-large-1.7", IN_FLIGHT_402);
		assert.match(t.rec.notifies.at(-1) ?? "", /did not send a usable Retry-After/);
		assert.deepEqual(await t.input("no 402 deadline to wait for"), { action: "continue" });
	} finally { await t.fire("session_shutdown"); }
});

test("command-looking text that reaches the input hook faces the wait gate in every mode", async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	t.pi.getCommands = () => [{ name: "multi-account", source: "extension" }, { name: "review", source: "prompt" }];
	const realWrite = process.stderr.write;
	try {
		await t.fire("after_provider_response", { status: 429, headers: { "Retry-After": "120" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		t.ctx.ui.setEditorText = () => {};
		t.ctx.ui.getEditorText = () => "";
		process.stderr.write = (() => true) as any;
		for (const mode of ["tui", "print", "json", "rpc"]) {
			t.ctx.mode = mode;
			t.ctx.hasUI = mode === "tui" || mode === "rpc";
			for (const text of ["/tmp/Second request text", "/unknown-thing please", " /multi-account status",
				"\t/multi-account status", "/multi-account status", "/model", "!ls"]) {
				assert.deepEqual(await t.input(text), { action: "handled" }, `${mode}: ${JSON.stringify(text)}`);
			}
		}
	} finally {
		process.stderr.write = realWrite;
		t.ctx.mode = undefined; t.ctx.hasUI = undefined;
		await t.fire("session_shutdown");
	}
});

for (const streamingBehavior of ["steer", "followUp"]) test(`a busy ${streamingBehavior} input cannot bypass the wait gate`, async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	try {
		await t.fire("after_provider_response", { status: 429, headers: { "Retry-After": "120" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		t.ctx.ui.setEditorText = () => {};
		t.ctx.ui.getEditorText = () => "";
		t.setIdle(false);
		const result = await t.fire("input", { type: "input", text: "queued while busy", source: "interactive", streamingBehavior });
		assert.deepEqual(result, { action: "handled" });
	} finally { await t.fire("session_shutdown"); }
});

test("an embedding SDK host in print mode with a UI gets the notice and keeps its exit status", async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider] });
	const writes: string[] = [];
	const realWrite = process.stderr.write;
	const realExit = process.exitCode;
	try {
		await t.fire("after_provider_response", { status: 429, headers: { "Retry-After": "120" } });
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		t.ctx.mode = "print";
		t.ctx.hasUI = true;
		const editor: string[] = [];
		t.ctx.ui.setEditorText = (text: string) => { editor.push(text); };
		t.ctx.ui.getEditorText = () => "";
		process.exitCode = undefined;
		process.stderr.write = ((chunk: any) => { writes.push(String(chunk)); return true; }) as any;
		assert.deepEqual(await t.input("embedded prompt"), { action: "handled" });
		process.stderr.write = realWrite;
		assert.match(t.rec.notifies.at(-1) ?? "", /prompt was not sent because claude-code.*Send it again/);
		assert.equal(process.exitCode, undefined, "the host owns its exit status");
		assert.doesNotMatch(writes.join(""), /prompt was not sent/);
		assert.deepEqual(editor, [], "print mode has no editor to restore into");
	} finally {
		process.stderr.write = realWrite;
		process.exitCode = realExit;
		t.ctx.mode = undefined;
		await t.fire("session_shutdown");
	}
});

test("reset <provider> after the write commits never reports 'Nothing was changed' when adoption fails", async () => {
	const target = EXTERNAL_CLAUDE_MODEL.provider;
	const until = Date.now() + 60 * 60_000;
	const t = setup({ current: EXTERNAL_CLAUDE_MODEL, seedState: { stateVersion: 5,
		exhaustedUntilByProvider: { [target]: until } } });
	try {
		await t.fire("session_start");
		// Another session writes a catalog entry this build cannot read.
		const disk = t.readState();
		disk.codexModelCatalogByProvider = { ...(disk.codexModelCatalogByProvider ?? {}),
			"openai-codex-account-9": { fetchedAt: Date.now(), models: "not-an-array" } };
		writeFileSync(STATE, JSON.stringify(disk));
		await t.command(`reset ${target}`);
		assert.doesNotMatch(t.rec.notifies.join("\n"), /Nothing was changed/);
		assert.match(t.rec.notifies.at(-1) ?? "", /cleared cooldowns for claude-code/);
		const state = t.readState();
		assert.equal(state.exhaustedUntilByProvider?.[target], undefined, "the reset is on disk");
		assert.equal(state.codexModelCatalogByProvider?.["openai-codex-account-9"]?.models, "not-an-array",
			"the sibling's entry is left alone");
		await finishError(t, "anthropic", "claude-opus-4-8", "503 service unavailable");
		assert.equal(t.readState().exhaustedUntilByProvider?.[target], undefined, "a later write does not resurrect it");
		assert.equal(t.readState().codexModelCatalogByProvider?.["openai-codex-account-9"]?.models, "not-an-array");
	} finally { await t.fire("session_shutdown"); }
});

test("reset <provider> under an occupied state lock changes nothing and reports failure; a retry succeeds", async () => {
	const target = EXTERNAL_CLAUDE_MODEL.provider, sibling = "claude-code-account-2";
	const until = Date.now() + 60 * 60_000;
	const t = setup({ current: EXTERNAL_CLAUDE_MODEL, seedState: { stateVersion: 5,
		exhaustedUntilByProvider: { [target]: until, [sibling]: until },
		exhaustedUntilByModel: { [`${target}/m`]: until, [`${sibling}/m`]: until } } });
	const lockfile = createRequire(import.meta.url)("proper-lockfile");
	try {
		await t.fire("session_start");
		const release = lockfile.lockSync(STATE, { realpath: false });
		try {
			await t.command(`reset ${target}`);
		} finally { release(); }
		assert.match(t.rec.notifies.at(-1) ?? "", /could not reset claude-code.*Nothing was changed/);
		assert.doesNotMatch(t.rec.notifies.join("\n"), /cleared cooldowns for claude-code/);
		assert.equal(t.readState().exhaustedUntilByProvider?.[target], until);
		const status = await t.command("status");
		void status;
		// Memory was not cleared either: the next ordinary write must not drop the target.
		await t.command(`reset unrelated-provider-that-does-not-exist`);
		assert.equal(t.readState().exhaustedUntilByProvider?.[target], until);
		// Another session adds a cooldown to the sibling meanwhile; the retried reset keeps it.
		const disk = t.readState();
		disk.exhaustedUntilByProvider[sibling] = until + 1;
		writeFileSync(STATE, JSON.stringify(disk));
		await t.command(`reset ${target}`);
		assert.match(t.rec.notifies.at(-1) ?? "", /cleared cooldowns for claude-code/);
		const state = t.readState();
		assert.equal(state.exhaustedUntilByProvider?.[target], undefined);
		assert.equal(state.exhaustedUntilByProvider?.[sibling], until + 1);
		assert.deepEqual(state.exhaustedUntilByModel, { [`${sibling}/m`]: until });
		// The merge baseline moved with the reset, so a later unrelated write cannot resurrect it.
		await finishError(t, "anthropic", "claude-opus-4-8", "503 service unavailable");
		assert.equal(t.readState().exhaustedUntilByProvider?.[target], undefined);
	} finally { await t.fire("session_shutdown"); }
});

test("unmanaged limit restoration respects a provider exclusion", async () => {
	const t = externalClaudeSetup();
	try {
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		assert.equal(t.ctx.model.provider, "anthropic");
		await t.command("exclude claude-code");
		await t.input("keep the original provider excluded");
		await t.fire("before_agent_start", { messageType: "user" });
		assert.equal(t.ctx.model.provider, "anthropic");
	} finally { await t.fire("session_shutdown"); }
});

test("a legacy unmanaged cooldown explains startup failover and can be reset without touching its sibling", async () => {
	const provider = EXTERNAL_CLAUDE_MODEL.provider;
	const t = setup({ current: EXTERNAL_CLAUDE_MODEL,
		accounts: { ...TWO_ACCOUNTS, [provider]: { type: "api_key", key: "fixture-legacy" } },
		hostModelsByProvider: { [provider]: [EXTERNAL_CLAUDE_MODEL.id] },
		seedCooldownsMsFromNow: { [provider]: 6 * 60 * 60_000, "unrelated-provider": 60_000 },
		config: { childProxy: false },
	});
	t.ctx.sessionManager = { getBranch: () => [] };
	try {
		const expiry = "(in ~6h)";
		await t.fire("session_start");
		assert.notEqual(t.ctx.model.provider, provider);
		assert.ok(t.rec.notifies.some(message => message.includes(expiry) &&
			message.includes("original cause unavailable") && message.includes(`/multi-account reset ${provider}`)));
		await t.command(`reset ${provider}`);
		assert.equal(t.readState().exhaustedUntilByProvider?.[provider], undefined);
		assert.ok(t.readState().exhaustedUntilByProvider?.["unrelated-provider"] > Date.now());
		await t.setModel(provider, EXTERNAL_CLAUDE_MODEL.id);
		await t.input("retry on the manually reselected provider");
		assert.deepEqual(t.ctx.model, EXTERNAL_CLAUDE_MODEL);
	} finally { await t.fire("session_shutdown"); }
});

test("a final unmanaged refusal preserves the wait for a cooling compatible account only", async () => {
	for (const enabled of [true, false]) {
		const t = setup({
			current: EXTERNAL_CLAUDE_MODEL,
			accounts: { ...ONE_ACCOUNT, "claude-code": { type: "oauth", access: "c-fixture", refresh: "c-refresh" } },
			hostModelsByProvider: { "claude-code": [EXTERNAL_CLAUDE_MODEL.id] },
			seedCooldownsMsFromNow: { anthropic: 1000 },
			config: { childProxy: false, autoContinue: true, resumeAfterAllAccountsRecover: enabled },
		});
		try {
			await t.fire("agent_start");
			await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
			assert.equal(Boolean(t.readState().pendingFrom), enabled);
			assert.equal(t.readState().exhaustedUntilByProvider?.[EXTERNAL_CLAUDE_MODEL.provider], undefined);
			if (enabled) {
				await wait(1300);
				assert.equal(t.ctx.model.provider, "anthropic");
				assert.equal(t.rec.continueCalls.length, 1);
				assert.equal(t.readState().pendingFrom, undefined);
			}
		} finally { await t.fire("session_shutdown"); }
	}
});

test("an unmanaged refusal with no fallback does not arm a retry in the same task", async () => {
	const t = externalClaudeSetup({ autoDiscover: false, fallbacks: [EXTERNAL_CLAUDE_MODEL.provider], autoContinue: true });
	try {
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(t.readState().pendingFrom, undefined);
		assert.match(t.rec.notifies.join("\n"), /no immediately available fallback.*claude-code.*Cooldown expires at/);
	} finally { await t.fire("session_shutdown"); }
});

test("unmanaged OAuth auth failures still get the long cooldown", async () => {
	const t = externalClaudeSetup();
	try {
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, "401 unauthorized");
		assert.equal(t.ctx.model.provider, "anthropic");
		const until = t.readState().exhaustedUntilByProvider?.[EXTERNAL_CLAUDE_MODEL.provider] ?? 0;
		assert.ok(until > Date.now() + 5 * 60 * 60_000);
		assert.ok(t.rec.notifies.some(notice => /expires at \S.* \(in ~[56]h/.test(notice) &&
			notice.includes("authentication failed") && notice.includes("/multi-account reset claude-code")));
	} finally { await t.fire("session_shutdown"); }
});

test("reset with a provider clears just that provider's cooldowns", async () => {
	const target = EXTERNAL_CLAUDE_MODEL.provider;
	const other = "claude-code-account-2";
	const until = Date.now() + 60_000;
	const modelCooldowns = { [`${target}/vendor/model`]: until, [`${other}/vendor/model`]: until };
	const deadKey = "fixture-dead";
	const tokenHash = createHash("sha256").update(deadKey).digest("hex").slice(0, 12);
	const invalidated = { "dead-account": { tokenHash, reason: "fixture refusal", at: Date.now() } };
	const t = setup({ current: EXTERNAL_CLAUDE_MODEL,
		accounts: { "dead-account": { type: "api_key", key: deadKey } },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: { [target]: until, [other]: until },
			exhaustedUntilByModel: modelCooldowns,
			invalidatedByProvider: invalidated,
		},
	});
	try {
		await t.command(`reset ${target}`);
		const state = t.readState();
		assert.deepEqual(state.exhaustedUntilByProvider, { [other]: until });
		assert.deepEqual(state.exhaustedUntilByModel, { [`${other}/vendor/model`]: until });
		assert.deepEqual(state.invalidatedByProvider, invalidated);
	} finally { await t.fire("session_shutdown"); }
});

test("reset with an unknown provider changes nothing and says so", async () => {
	const until = Date.now() + 60_000;
	const t = setup({ current: EXTERNAL_CLAUDE_MODEL,
		seedState: { stateVersion: 5, exhaustedUntilByProvider: { [EXTERNAL_CLAUDE_MODEL.provider]: until } } });
	try {
		await t.command("reset claud-code");
		assert.equal(t.readState().exhaustedUntilByProvider?.[EXTERNAL_CLAUDE_MODEL.provider], until);
		assert.match(t.rec.notifies.at(-1) ?? "", /unknown provider "claud-code"; nothing was reset/);
	} finally { await t.fire("session_shutdown"); }
});

test("resetting a provider that refused the current task explains it stays skipped until the next message", async () => {
	const t = externalClaudeSetup();
	try {
		await finishError(t, EXTERNAL_CLAUDE_MODEL.provider, EXTERNAL_CLAUDE_MODEL.id, EXTERNAL_CLAUDE_429);
		await t.command("reset claude-code");
		assert.match(t.rec.notifies.at(-1) ?? "", /cleared cooldowns for claude-code\. .*until your next message/);
	} finally { await t.fire("session_shutdown"); }
});

test("neverFailoverProviders leaves an unmanaged provider's own retry logic alone", async () => {
	const t = setup({
		// Same situation as the test above — an actionable error on the ACTIVE unmanaged
		// provider — except the user has told us this provider owns its retries.
		current: { provider: "self-retrying", id: "some-model" },
		config: { neverFailoverProviders: ["self-retrying"] },
	});
	await finishError(
		t,
		"self-retrying",
		"some-model",
		"You exceeded your current quota, please check your plan and billing details. insufficient_quota",
	);
	assert.equal(
		t.rec.setModels.length,
		0,
		`must not switch underneath a provider that retries itself, got: ${t.rec.setModels.join(", ")}`,
	);
	const log = readDebugLog();
	assert.ok(
		log.some(
			(entry) =>
				entry.kind === "failover_suppressed" &&
				entry.provider === "self-retrying",
		),
		"the suppression must be visible in the black-box log, not silent",
	);
});

// Exercise every preflight independently: startup must not accidentally mask input's bug.
for (const boundary of ["session_start", "input", "before_agent_start"]) {
	for (const health of ["provider cooldown", "model cooldown", "invalidated", "auth unknown"]) {
		test(`neverFailoverProviders preserves an exempt route at ${boundary} with ${health}`, async () => {
			const current = { provider: "cerebras", id: "qwen-3.8-27b" };
			const until = Date.now() + 6 * 60 * 60 * 1000;
			const t = setup({
				current,
				accounts: { ...TWO_ACCOUNTS, ...(health === "auth unknown" ? {} : {
					cerebras: { type: "api_key", key: "fixture-only" },
				}) },
				config: { neverFailoverProviders: ["cerebras"], includeOtherProviders: false, childProxy: false },
				seedState: {
					stateVersion: 5,
					exhaustedUntilByProvider: health === "provider cooldown" ? { cerebras: until } : {},
					exhaustedUntilByModel: health === "model cooldown" ? { "cerebras/qwen-3.8-27b": until } : {},
					invalidatedByProvider: health === "invalidated" ? { cerebras: "fixture refusal" } : {},
				},
			});
			try {
				if (boundary === "input") assert.equal((await t.input("test request"))?.action, "continue");
				else await t.fire(boundary);
				assert.deepEqual(t.ctx.model, current);
				assert.deepEqual(t.rec.setModels, []);
				assert.equal(t.readState().pendingFrom, undefined);
				assert.equal(t.rec.sent.length, 0);
				assert.doesNotMatch(t.rec.notifies.join("\n"), /selected account unavailable|no account is ready/);
			} finally { await t.fire("session_shutdown"); }
		});
	}
}

test("preflight still routes an unavailable non-exempt provider", async () => {
	const t = setup({ current: { provider: "cerebras", id: "qwen-3.8-27b" },
		accounts: { ...TWO_ACCOUNTS, cerebras: { type: "api_key", key: "fixture-only" } },
		config: { neverFailoverProviders: ["openrouter"], childProxy: false },
		seedCooldownsMsFromNow: { cerebras: 6 * 60 * 60 * 1000 } });
	try {
		await t.input("test request");
		assert.notEqual(t.ctx.model.provider, "cerebras");
		assert.ok(t.rec.setModels.length > 0);
	} finally { await t.fire("session_shutdown"); }
});

test("neverFailoverProviders retains documented managed-provider behavior", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { neverFailoverProviders: ["anthropic"], childProxy: false },
		seedCooldownsMsFromNow: { anthropic: 6 * 60 * 60 * 1000 } });
	try {
		await t.input("test request");
		assert.notEqual(t.ctx.model.provider, "anthropic");
	} finally { await t.fire("session_shutdown"); }
});

test("neverFailoverProviders leaves native compaction on the exempt provider despite stale cooldown", async () => {
	const t = setup({ current: { provider: "cerebras", id: "qwen-3.8-27b" },
		config: { neverFailoverProviders: ["cerebras"], childProxy: false },
		seedCooldownsMsFromNow: { cerebras: 6 * 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "fixture-only" },
		compactFn: async () => { throw new Error("must use native compaction"); } });
	try {
		const result = await t.fire("session_before_compact", { reason: "threshold",
			preparation: { messagesToSummarize: [], firstKeptEntryId: "e1", tokensBefore: 1000 },
			signal: { aborted: false } });
		assert.equal(result, undefined);
		assert.deepEqual(t.rec.compactionAuthFor, []);
	} finally { await t.fire("session_shutdown"); }
});

test("adding neverFailoverProviders while a retry is pending cancels that extension-owned wake", async () => {
	const t = setup({ current: { provider: "cerebras", id: "qwen-3.8-27b" },
		accounts: { ...TWO_ACCOUNTS, cerebras: { type: "api_key", key: "fixture-only" } },
		config: { childProxy: false, transientCooldownMs: 25, pendingPollMs: 25 } });
	try {
		await finishError(t, "cerebras", "qwen-3.8-27b", "503 service unavailable");
		assert.equal(t.readState().pendingFrom, "cerebras/qwen-3.8-27b");
		const config = JSON.parse(readFileSync(CONFIG, "utf8"));
		writeFileSync(CONFIG, JSON.stringify({ ...config, neverFailoverProviders: ["cerebras"] }));
		await t.command("reload");
		await wait(1300);
		assert.equal(t.readState().pendingFrom, undefined);
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(t.rec.continueCalls.length, 0);
		assert.equal(t.rec.sent.length, 0);
	} finally { await t.fire("session_shutdown"); }
});

test("neverFailoverProviders still permits a manual switch away from an exempt route", async () => {
	const t = setup({ current: { provider: "cerebras", id: "qwen-3.8-27b" },
		config: { neverFailoverProviders: ["cerebras"], childProxy: false } });
	try {
		await t.command("switch openai-codex-account-2");
		assert.equal(t.ctx.model.provider, "openai-codex-account-2");
	} finally { await t.fire("session_shutdown"); }
});

test("neverFailoverProviders does not disable failover for other providers", async () => {
	const t = setup({
		current: { provider: "openai", id: "gpt-5.5" },
		config: { neverFailoverProviders: ["some-other-provider"] },
	});
	await finishError(
		t,
		"openai",
		"gpt-5.5",
		"You exceeded your current quota, please check your plan and billing details. insufficient_quota",
	);
	assert.ok(
		t.rec.setModels.length > 0,
		"an unrelated pin must not suppress a normal rescue",
	);
});

test("a limit error on an unmanaged provider that is NOT the active model is ignored (no hijack)", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	// Background error from some unrelated provider the user is NOT on → must be ignored.
	await finishError(t, "deepseek", "deepseek-chat", "429 quota exceeded");
	assert.equal(
		t.rec.setModels.length,
		0,
		"an unrelated background provider error must not trigger a switch",
	);
});

test("failover prefers the latest model: a turn stuck on gpt-5.4 is upgraded back to gpt-5.5 on a codex→codex switch", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	// The active codex turn is on the OLD model gpt-5.4. A same-family failover must NOT carry
	// 5.4 forward — it must select the newest preferred model (gpt-5.5).
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.4" },
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.4",
		"429 rate_limit_error",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.endsWith("/gpt-5.5")),
		`must upgrade to the latest model, got: ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.endsWith("/gpt-5.4")),
		"must not carry the downgraded gpt-5.4 forward",
	);
});

test("exhausted account fails over to a sibling with the same model before any other family", async () => {
	// Live log 2026-08-19: kimi-coding-account-2/k3 exhausted → anthropic-account-2/claude-opus-5
	// because confirmation and preferLatestModel ranked across families. Anthropic is FIRST in
	// the ring so only same-identity ranking can save this.
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "kimi-coding-account-2", id: "k3" },
		thinkingLevel: "high",
		config: { providerOrder: ["anthropic", "kimi-coding"] },
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(
		t,
		"kimi-coding-account-2",
		"k3",
		"429 rate_limit_error",
	);
	assert.equal(
		t.rec.setModels[0],
		"kimi-coding/k3",
		`must take the other Kimi slot at k3, not a random family flagship; got ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.startsWith("anthropic")),
		`must not jump to Claude while a Kimi sibling can take k3; got ${t.rec.setModels.join(", ")}`,
	);
	assert.equal(
		t.thinkingLevel(),
		"high",
		"the session thinking level must survive the sibling switch",
	);
});

test("a sibling that already refused yields to another family", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "kimi-coding", id: "k3" },
		config: { providerOrder: ["anthropic", "kimi-coding"] },
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(t, "kimi-coding", "k3", "429 rate_limit_error");
	assert.equal(
		t.rec.setModels[0],
		"kimi-coding-account-2/k3",
		`first hop stays in family; got ${t.rec.setModels.join(", ")}`,
	);
	await finishError(
		t,
		"kimi-coding-account-2",
		"k3",
		"429 rate_limit_error",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("anthropic/")),
		`after the sibling also refused, another family must take over; got ${t.rec.setModels.join(", ")}`,
	);
	assert.equal(
		t.rec.setModels.filter((m) => m.startsWith("kimi-coding/")).length,
		0,
		`must not ping-pong back to the sibling that just refused; got ${t.rec.setModels.join(", ")}`,
	);
});

test("a fresh provider verdict of 100% skips the dead Codex sibling", async () => {
	// Live 2026-09-03: Sol failed, then automation selected two Codex accounts whose fresh usage
	// snapshots already said 100% / blocked. The user paid for those redundant refusals with two
	// broken turns. Only a manual next may override this evidence; automatic routing must not.
	const now = Date.now();
	const t = setup({
		accounts: {
			"openai-codex": {
				type: "oauth",
				access: "c1",
				refresh: "cr1",
				accountId: "plus-1",
			},
			"openai-codex-account-2": {
				type: "oauth",
				access: "c2",
				refresh: "cr2",
				accountId: "free-2",
			},
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		thinkingLevel: "high",
		config: { providerOrder: ["anthropic", "openai-codex"] },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {
				"openai-codex-account-2": now + 10 * 60 * 1000,
			},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					serviceable: false,
					plan: "free",
					primary: {
						usedPercent: 100,
						resetAt: now + 60 * 60 * 1000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(
		t,
		"openai-codex",
		"gpt-5.5",
		"You have hit your ChatGPT usage limit (plus plan). Try again in ~1596 min.",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("anthropic/claude-opus-")),
		`Opus is the compatible live peer after a frontier Codex slot is known spent; got ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.startsWith("openai-codex-account-2/")),
		`the explicitly blocked sibling must not be retried automatically; got ${t.rec.setModels.join(", ")}`,
	);
	assert.equal(
		t.thinkingLevel(),
		"high",
		"the session thinking level must survive the cross-provider switch",
	);
	const afterHop = t.rec.setModels.length;
	await t.fire("before_agent_start", {});
	assert.equal(
		t.rec.setModels.length,
		afterHop,
		`the compatible live hop must survive last-moment preflight; it bounced to ${t.rec.setModels.slice(afterHop).join(", ")}`,
	);
});

test("cursor failover keeps grok and thinking level instead of jumping to another family", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "c1", refresh: "cr1" },
			"cursor-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "cursor-account-2", id: "cursor-grok-4.6" },
		thinkingLevel: "high",
		config: { includeCursor: true, providerOrder: ["anthropic", "cursor"] },
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(
		t,
		"cursor-account-2",
		"cursor-grok-4.6",
		"429 rate_limit_error",
	);
	assert.equal(
		t.rec.setModels[0],
		"cursor/cursor-grok-4.6",
		`must take the other Cursor slot at grok, not Claude; got ${t.rec.setModels.join(", ")}`,
	);
	assert.equal(t.thinkingLevel(), "high");
	uninstallCursorProvider();
});

test("cursor-grok-4.6-high on one account matches folded grok on a sibling", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "c1", refresh: "cr1" },
			"cursor-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "cursor-account-2", id: "cursor-grok-4.6-high" },
		thinkingLevel: "high",
		config: { includeCursor: true, providerOrder: ["anthropic", "cursor"] },
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(
		t,
		"cursor-account-2",
		"cursor-grok-4.6-high",
		"429 rate_limit_error",
	);
	assert.equal(
		t.rec.setModels[0],
		"cursor/cursor-grok-4.6",
		`effort suffix is the thinking level, not a different model; got ${t.rec.setModels.join(", ")}`,
	);
	assert.equal(t.thinkingLevel(), "high");
	uninstallCursorProvider();
});

// ---------------------------------------------------------------------------
// A new OpenAI generation must not require a release of this extension (issue #2)
// ---------------------------------------------------------------------------

test("a Codex generation only the HOST knows about (gpt-5.6) wins without a release: no silent fallback to gpt-5.5", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "codex-2",
		},
	};
	// Pi already ships gpt-5.6; this extension's static list stops at gpt-5.5. Before the fix
	// the static list was consulted first, so failover landed on gpt-5.5 — a silent downgrade
	// that needed a new release for every OpenAI generation.
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		hostCodexModels: ["gpt-5.6", "gpt-5.5", "gpt-5.4", "gpt-5.4-mini"],
	});

	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");

	assert.ok(
		t.rec.setModels.some((m) => m.endsWith("/gpt-5.6")),
		`must select the newest generation the host knows, got: ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.endsWith("/gpt-5.5")),
		`must not fall back to the older generation, got: ${t.rec.setModels.join(", ")}`,
	);
	await t.fire("session_shutdown");
});

test("ordinary Opus/Sol failover cannot promote itself into Astra or Fable", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": { type: "oauth", access: "c", refresh: "cr", accountId: "codex-2" },
		},
		current: { provider: "anthropic", id: "claude-opus-5" },
		hostCodexModels: ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.5"],
		hostModelsByProvider: { anthropic: ["claude-fable-5-1", "claude-opus-5"] },
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-5", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.6-sol");
	assert.ok(!t.rec.setModels.some((model) => /astra|fable/i.test(model)));
	await t.fire("session_shutdown");
});

test("versioned Astra cannot silently fail over to Luna on a real authentication refusal", async () => {
	const id = "gpt-6.3-astra", provider = "openai-codex-account-8";
	const t = setup({ current: { provider, id }, accounts: {
		[provider]: { type: "oauth", access: "a", refresh: "r", accountId: "one" },
		"openai-codex-account-3": { type: "oauth", access: "b", refresh: "s", accountId: "two" },
	}, hostCodexModels: ["gpt-6-luna"], config: { childProxy: false, preferLatestModel: false } });
	try {
		await t.fire("session_start");
		await finishError(t, provider, id, "Provided authentication token is expired. Please try signing in again.");
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(modelQualityBand(id, provider), "apex");
		assert.equal(modelQualityBand("gpt-6.10-astra", "openai"), "apex");
		assert.equal(modelQualityBand(id, "cursor"), undefined);
	} finally { await t.fire("session_shutdown"); }
});

test("manually selected Astra stays apex: exact sibling first, then native Fable", async () => {
	const t = setup({
		accounts: {
			"openai-codex": { type: "oauth", access: "c1", refresh: "cr1", accountId: "codex-1" },
			"openai-codex-account-2": { type: "oauth", access: "c2", refresh: "cr2", accountId: "codex-2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "openai-codex", id: "gpt-6-astra" },
		hostCodexModels: ["gpt-6-astra", "gpt-5.6-sol"],
		hostModelsByProvider: { anthropic: ["claude-fable-5-1", "claude-fable-5", "claude-opus-5"] },
	});
	await t.fire("session_start");
	await t.fire("model_select", { model: { provider: "openai-codex", id: "gpt-6-astra" } });
	await finishError(t, "openai-codex", "gpt-6-astra", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-6-astra");
	await finishError(t, "openai-codex-account-2", "gpt-6-astra", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "anthropic/claude-fable-5-1");
	assert.ok(!t.rec.setModels.some((model) => /(?:sol|opus)/i.test(model)), "apex must not silently downgrade");
	await t.fire("session_shutdown");
});

test("Fable model unavailability tries the same-family apex version before Astra", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": { type: "oauth", access: "c", refresh: "cr", accountId: "codex-2" },
		},
		current: { provider: "anthropic", id: "claude-fable-5-1" },
		hostCodexModels: ["gpt-6-astra", "gpt-5.6-sol"],
		hostModelsByProvider: { anthropic: ["claude-fable-5-1", "claude-fable-5", "claude-opus-5"] },
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-fable-5-1", "model not found");
	assert.equal(t.rec.setModels.at(-1), "anthropic/claude-fable-5");
	await finishError(t, "anthropic", "claude-fable-5", "model not found");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-6-astra");
	await t.fire("session_shutdown");
});

test("numbered Anthropic slots inherit native Fable metadata from the host catalog", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a1", refresh: "ar1" },
			"anthropic-account-2": { type: "oauth", access: "a2", refresh: "ar2" },
		},
		current: { provider: "anthropic", id: "claude-fable-5-1" },
		hostModelsByProvider: { anthropic: ["claude-fable-5-1", "claude-fable-5", "claude-opus-5"] },
	});
	await t.fire("session_start");
	const fable = t.ctx.modelRegistry.find("anthropic-account-2", "claude-fable-5-1");
	assert.equal(fable?.api, "anthropic-messages");
	assert.deepEqual(fable?.input, ["text", "image"]);
	assert.equal(fable?.contextWindow, 1_000_000);
	assert.equal(fable?.maxTokens, 128_000);
	assert.deepEqual(fable?.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
	await t.fire("session_shutdown");
});

test("native apex sessions do not activate paid OpenAI/OpenRouter fallback without an explicit target", async () => {
	const accounts: Account = {
		"openai-codex": { type: "oauth", access: "c", refresh: "cr", accountId: "codex" },
		openai: { type: "api_key", key: "paid-openai" },
		openrouter: { type: "api_key", key: "paid-router" },
	};
	const hostModelsByProvider = {
		openai: ["gpt-6-astra"],
		openrouter: ["anthropic/claude-fable-5.1"],
	};
	const closed = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-6-astra" },
		hostCodexModels: ["gpt-6-astra", "gpt-5.6-sol"],
		hostModelsByProvider,
	});
	await closed.fire("session_start");
	await finishError(closed, "openai-codex", "gpt-6-astra", "429 rate_limit_error");
	assert.deepEqual(closed.rec.setModels, [], "auto-discovery alone is not permission to spend a paid apex route");
	await closed.fire("session_shutdown");

	const optedIn = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-6-astra" },
		config: { fallbacks: ["openai/gpt-6-astra"] },
		hostCodexModels: ["gpt-6-astra", "gpt-5.6-sol"],
		hostModelsByProvider,
	});
	await optedIn.fire("session_start");
	await finishError(optedIn, "openai-codex", "gpt-6-astra", "429 rate_limit_error");
	assert.equal(optedIn.rec.setModels.at(-1), "openai/gpt-6-astra");
	await optedIn.fire("session_shutdown");
});

test("an unreleased Codex generation is also selectable on a numbered account alias, not just the base provider", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "codex-2",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "d",
			refresh: "dr",
			accountId: "codex-3",
		},
	};
	// Alias slots are registered from the extension's static model list, so a host-only model
	// would not be *findable* on them even once it was ranked first.
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.6" },
		hostCodexModels: ["gpt-5.6", "gpt-5.5"],
	});

	await t.fire("session_start");
	await finishError(t, "openai-codex-account-2", "gpt-5.6", "429 rate_limit_error");

	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-3/gpt-5.6");
	await t.fire("session_shutdown");
});

test("failover never downgrades across accounts: gpt-5.5 on a healthy account beats gpt-5.4 on a nearer account", async () => {
	// Reproduces the reported bug: on rotation the model silently dropped from gpt-5.5 to gpt-5.4.
	// Root cause: fallback candidates were ranked ONLY by account rotation index + cooldown, so an
	// older model on a nearer (lower-index) account beat the newest model on a healthy farther
	// account. Model recency must be the PRIMARY tiebreak when preferLatestModel is on.
	const now = Date.now();
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: false,
			fallbacks: [
				"anthropic",
				"openai-codex-account-2",
				"openai-codex-account-3",
			],
		},
		// gpt-5.5 is model-cooled on the NEARER account (account-2) only; that account is otherwise
		// healthy, so account-2/gpt-5.4 is available RIGHT NOW. account-3/gpt-5.5 is fully healthy.
		// The old rotIndex-only ranking would grab account-2/gpt-5.4 (nearer) and downgrade.
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {
				"openai-codex-account-2/gpt-5.5": now + 30 * 60 * 1000,
			},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(
		t.rec.setModels[0],
		"openai-codex-account-3/gpt-5.5",
		`must pick the newest model on a healthy account, not a nearer account's gpt-5.4; got: ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.endsWith("/gpt-5.4")),
		"must never downgrade to gpt-5.4 while gpt-5.5 is available on any healthy account",
	);
});

test("preferredModels config override pins the newest model per provider without a code change", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] } },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(
		t.rec.setModels.some((m) => m.endsWith("/gpt-5.5")),
		`override should select gpt-5.5, got: ${t.rec.setModels.join(", ")}`,
	);
});

test("a persisted same-band pin outranks catalog defaults and survives reload and restart", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] } } });
	await t.command("pin openai-codex-account-2/gpt-5.4");
	await t.command("reload");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.4");
	await t.fire("session_shutdown");
	const restarted = setup({ preserveConfig: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	await finishError(restarted, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(restarted.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.4");
	await restarted.fire("session_shutdown");
	const unpinned = setup({ preserveConfig: true });
	await unpinned.command("unpin openai-codex");
	await unpinned.fire("session_shutdown");
	const fresh = setup({ preserveConfig: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	await finishError(fresh, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(fresh.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.5");
	await fresh.fire("session_shutdown");
});

test("a different model pin cannot displace a healthy exact sibling as a fake upgrade", async () => {
	const accounts = {
		"openai-codex-account-2": { type: "oauth", access: "two", refresh: "two-r", accountId: "two" },
		"openai-codex-account-3": { type: "oauth", access: "three", refresh: "three-r", accountId: "three" },
	};
	const t = setup({ accounts, current: { provider: "openai-codex-account-2", id: "gpt-5.4" },
		config: { preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] }, pinnedModels: { "openai-codex": "gpt-5.5" } } });
	await finishError(t, "openai-codex-account-2", "gpt-5.4", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-3/gpt-5.4");
	await t.fire("session_shutdown");
});

test("a selected older pin stays on its exact sibling instead of upgrading to a default", async () => {
	const t = setup({ accounts: {
		"openai-codex-account-2": { type: "oauth", access: "two", refresh: "two-r", accountId: "two" },
		"openai-codex-account-3": { type: "oauth", access: "three", refresh: "three-r", accountId: "three" },
	}, current: { provider: "openai-codex-account-2", id: "gpt-5.4" },
		config: { preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] }, pinnedModels: { "openai-codex": "gpt-5.4" } } });
	await finishError(t, "openai-codex-account-2", "gpt-5.4", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-3/gpt-5.4");
	await t.fire("session_shutdown");
});

test("cheap pins cannot demote frontier work but explicit cheap selection keeps that band", async () => {
	const accounts = { anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": { type: "oauth", access: "two", refresh: "two-r", accountId: "two" },
		"openai-codex-account-3": { type: "oauth", access: "three", refresh: "three-r", accountId: "three" } };
	const config = { pinnedModels: { "openai-codex": "gpt-5.6-luna" }, preferredModels: { "openai-codex": ["gpt-5.6-sol", "gpt-5.6-luna"] } };
	const frontier = setup({ accounts, config, current: { provider: "anthropic", id: "claude-opus-4-8" }, hostCodexModels: ["gpt-5.6-sol", "gpt-5.6-luna"] });
	await finishError(frontier, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(frontier.rec.setModels.at(-1)?.endsWith("/gpt-5.6-sol"));
	assert.ok(!frontier.rec.setModels.some(model => model.endsWith("/gpt-5.6-luna")));
	await frontier.fire("session_shutdown");
	const cheap = setup({ accounts, config, hostCodexModels: ["gpt-5.6-sol", "gpt-5.6-luna"], current: { provider: "openai-codex-account-2", id: "gpt-5.6-luna" } });
	await finishError(cheap, "openai-codex-account-2", "gpt-5.6-luna", "429 rate_limit_error");
	assert.equal(cheap.rec.setModels.at(-1), "openai-codex-account-3/gpt-5.6-luna");
	await cheap.fire("session_shutdown");
});

test("issue 91: a pinned Grok 4.7 participates in frontier failover and provider-only switching", async () => {
	for (const operation of ["failover", "switch"]) {
		const t = setup({ accounts: { anthropic: { type: "oauth", access: "synthetic-anthropic", refresh: "synthetic-anthropic-refresh" }, xai: { type: "oauth", access: "synthetic-xai", refresh: "synthetic-xai-refresh" } },
			current: { provider: "anthropic", id: "claude-opus-4-8" }, hostModelsByProvider: { xai: ["grok-4.6", "grok-4.7"] }, config: { pinnedModels: { xai: "grok-4.7" }, autoContinue: false, showUsage: false } });
		try {
			if (operation === "failover") await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
			else await t.command("switch xai");
			assert.equal(t.rec.setModels.at(-1), "xai/grok-4.7", operation);
		} finally { await t.fire("session_shutdown"); }
	}
});

test("missing and model-cooled pins stay saved without bypassing availability", async () => {
	for (const pin of ["gpt-future-sol", "gpt-5.4"]) {
		const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { pinnedModels: { "openai-codex": pin }, preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] } },
			seedState: { stateVersion: 5, exhaustedUntilByModel: { "openai-codex-account-2/gpt-5.4": Date.now() + 600_000 } } });
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
		assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.5");
		assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels["openai-codex"], pin);
		await t.fire("session_shutdown");
	}
});

test("a cheap model pin cannot change tier through a provider-only switch", async () => {
	const manual = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, hostCodexModels: ["gpt-5.6-sol", "gpt-5.6-luna"],
		config: { pinnedModels: { "openai-codex": "gpt-5.6-luna" }, preferredModels: { "openai-codex": ["gpt-5.6-sol", "gpt-5.6-luna"] } } });
	await manual.command("switch openai-codex-account-2");
	assert.equal(manual.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.6-sol");
	await manual.command("switch openai-codex-account-2/gpt-5.6-luna");
	assert.equal(manual.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.6-luna", "an explicit model selection owns the cheaper tier");
	await manual.fire("session_shutdown");
});

test("a cheap model pin cannot downgrade automatically routed compaction", async () => {
	const compact = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, hostCodexModels: ["gpt-5.6-sol", "gpt-5.6-luna"],
		config: { pinnedModels: { "openai-codex": "gpt-5.6-luna" }, preferredModels: { "openai-codex": ["gpt-5.6-sol", "gpt-5.6-luna"] } },
		seedCooldownsMsFromNow: { anthropic: 3600_000 }, compactionAuth: { ok: false } });
	await compact.fire("session_before_compact", { reason: "overflow", preparation: { messagesToSummarize: [], firstKeptEntryId: "e1", tokensBefore: 250000 }, signal: { aborted: false } });
	assert.equal(compact.rec.compactionAuthFor[0], "openai-codex-account-2/gpt-5.6-sol");
	assert.ok(!compact.rec.compactionAuthFor.some(model => model.endsWith("/gpt-5.6-luna")));
	await compact.fire("session_shutdown");
});

test("a missing pin cannot suppress a custom provider's existing catalog on provider-only switch", async () => {
	const t = setup({ accounts: { zai: { type: "api_key", key: "custom-fixture" } }, current: { provider: "anthropic", id: "claude-opus-4-8" },
		hostModelsByProvider: { zai: ["glm-5.2"] }, config: { pinnedModels: { zai: "future-model" } } });
	const find = t.ctx.modelRegistry.find;
	t.ctx.modelRegistry.find = (provider: string, id: string) => provider === "zai" && id !== "glm-5.2" ? undefined : find(provider, id);
	await t.command("switch zai");
	assert.equal(t.rec.setModels.at(-1), "zai/glm-5.2");
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels.zai, "future-model");
	await t.fire("session_shutdown");
});

test("a model pin is not paid-apex fallback consent", async () => {
	const t = setup({ accounts: { anthropic: { type: "oauth", access: "a", refresh: "ar" }, openai: { type: "api_key", key: "paid-fixture" } },
		current: { provider: "anthropic", id: "claude-fable-5-1" },
		hostModelsByProvider: { anthropic: ["claude-fable-5-1"], openai: ["gpt-6-astra"] },
		config: { pinnedModels: { openai: "gpt-6-astra" }, autoContinue: false } });
	await finishError(t, "anthropic", "claude-fable-5-1", "429 rate_limit_error");
	assert.ok(!t.rec.setModels.some(model => model.startsWith("openai/")));
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels.openai, "gpt-6-astra");
	await t.fire("session_shutdown");
});

test("failover messages are stamped with the running version so a stale (un-restarted) Pi window is obvious at a glance", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(
		t.rec.notifies.some((n) => /Provider failover \[v\d+\.\d+\.\d+\]:/.test(n)),
		"the switch message carries [vX.Y.Z]; its ABSENCE in a window means that window runs old code",
	);
});

test("persisted Codex catalog is registered before session_start so scoped models can resolve", () => {
	const provider = "openai-codex-account-2";
	const model = {
		id: "gpt-5.6-sol",
		name: "GPT-5.6 Sol",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
	};
	const t = setup({
		config: { autoDiscoverModels: true },
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				[provider]: { fetchedAt: Date.now(), models: [model] },
			},
		},
	});

	assert.equal(
		t.ctx.modelRegistry.find(provider, model.id)?.name,
		model.name,
		"the cached alias model must exist during extension initialization, before Pi resolves enabledModels",
	);
});

test("an empty persisted Codex catalog keeps the static fallback through session_start", async () => {
	const provider = "openai-codex-account-2";
	const t = setup({
		config: { autoDiscoverModels: true },
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				[provider]: { fetchedAt: Date.now(), models: [] },
			},
		},
	});

	await t.fire("session_start");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.5")?.name, "GPT-5.5");
	await t.fire("session_shutdown");
});

test("disabled Codex discovery ignores persisted catalogs and keeps host models on aliases", async () => {
	const provider = "openai-codex-account-2";
	const t = setup({
		config: { autoDiscoverModels: false },
		hostCodexModels: ["gpt-5.7-sol"],
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				[provider]: {
					fetchedAt: Date.now(),
					models: [{ id: "gpt-5.6-sol", name: "Cached 5.6 Sol" }],
				},
			},
		},
	});

	await t.fire("session_start");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.7-sol")?.id, "gpt-5.7-sol");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.6-sol"), undefined);
	await t.fire("session_shutdown");
});

test("reload disabling Codex discovery replaces cached alias models with host models", async () => {
	const provider = "openai-codex-account-2";
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoDiscoverModels: true },
		hostCodexModels: ["gpt-5.7-sol"],
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				[provider]: {
					fetchedAt: Date.now(),
					models: [{ id: "gpt-5.6-sol", name: "Cached 5.6 Sol" }],
				},
			},
		},
	});
	await t.fire("session_start");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.6-sol")?.name, "Cached 5.6 Sol");

	writeFileSync(CONFIG, JSON.stringify({ autoDiscoverModels: false }));
	await t.command("reload");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.7-sol")?.id, "gpt-5.7-sol");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.6-sol"), undefined);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.rec.setModels.at(-1), provider + "/gpt-5.7-sol");
	await t.fire("session_shutdown");
});

test("the public Pi model registry preserves account-specific Codex availability", async () => {
	const accounts = {
		"openai-codex": { type: "oauth", access: "base", refresh: "base-r", accountId: "base" },
		"openai-codex-account-5": { type: "oauth", access: "five", refresh: "five-r", accountId: "five" },
	};
	const model = (id: string) => ({ id, name: id, reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 272000, maxTokens: 128000 });
	const t = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { autoDiscoverModels: true, onlyActive: true },
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				"openai-codex": { fetchedAt: Date.now(), models: [model("gpt-5.6-sol"), model("gpt-5.6-terra")] },
				"openai-codex-account-5": { fetchedAt: Date.now(), models: [model("gpt-5.6-terra"), model("gpt-5.5")] },
			},
		},
	});
	await t.fire("session_start");
	const snapshot = { models: t.ctx.modelRegistry.getAll() };
	const base = snapshot.models.filter((entry: any) => entry.provider === "openai-codex").map((entry: any) => entry.id);
	const account5 = snapshot.models.filter((entry: any) => entry.provider === "openai-codex-account-5").map((entry: any) => entry.id);
	assert.ok(base.includes("gpt-5.6-sol"));
	assert.deepEqual(account5.sort(), ["gpt-5.5", "gpt-5.6-terra"]);
});

test("Sol rotation stays frontier: next skips a Terra-only account and preserves effort", async () => {
	const accounts = {
		"openai-codex": { type: "oauth", access: "base", refresh: "base-r", accountId: "base" },
		"openai-codex-account-2": { type: "oauth", access: "two", refresh: "two-r", accountId: "two" },
		"openai-codex-account-5": { type: "oauth", access: "five", refresh: "five-r", accountId: "five" },
		anthropic: { type: "oauth", access: "anthropic", refresh: "anthropic-r" },
	};
	const model = (id: string) => ({
		id,
		name: id,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272000,
		maxTokens: 128000,
	});
	const t = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		thinkingLevel: "xhigh",
		config: { autoDiscoverModels: true, preferLatestModel: false },
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				"openai-codex": { fetchedAt: Date.now(), models: [model("gpt-5.6-sol")] },
				"openai-codex-account-2": { fetchedAt: Date.now(), models: [model("gpt-5.6-sol")] },
				"openai-codex-account-5": { fetchedAt: Date.now(), models: [model("gpt-5.6-terra")] },
			},
		},
	});
	await t.fire("agent_start");
	await t.command("next");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.6-sol");
	assert.equal(t.thinkingLevel(), "xhigh");

	await t.command("next");
	assert.match(
		t.rec.setModels.at(-1) ?? "",
		/^anthropic\/claude-opus-/,
		"a Terra-only slot must be skipped; Opus is the cross-provider frontier peer",
	);
	assert.equal(t.thinkingLevel(), "xhigh", "manual rotation must keep the user's effort");
	assert.ok(
		!t.rec.setModels.includes("openai-codex-account-5/gpt-5.6-terra"),
		"Sol must never silently become Terra",
	);
	await t.fire("session_shutdown");
});

test("automatic failover from Sol never lands on a Terra-only account", async () => {
	const accounts = {
		"openai-codex": { type: "oauth", access: "base", refresh: "base-r", accountId: "base" },
		"openai-codex-account-5": { type: "oauth", access: "five", refresh: "five-r", accountId: "five" },
		anthropic: { type: "oauth", access: "anthropic", refresh: "anthropic-r" },
	};
	const model = (id: string) => ({ id, name: id, reasoning: true, input: ["text"] });
	const t = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { autoDiscoverModels: true, preferLatestModel: false },
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				"openai-codex": { fetchedAt: Date.now(), models: [model("gpt-5.6-sol")] },
				"openai-codex-account-5": { fetchedAt: Date.now(), models: [model("gpt-5.6-terra")] },
			},
		},
	});
	await finishError(t, "openai-codex", "gpt-5.6-sol", "429 usage limit");
	assert.match(t.rec.setModels.at(-1) ?? "", /^anthropic\/claude-opus-/);
	assert.ok(!t.rec.setModels.some((entry) => entry.endsWith("/gpt-5.6-terra")));
	await t.fire("session_shutdown");
});

test(
	"live OpenAI catalog adds an unseen flagship to account aliases and failover selects it at high",
	{ concurrency: false },
	async (testContext) => {
		testContext.mock.method(globalThis, "fetch", async () =>
			new Response(
				JSON.stringify({
					models: [
						{
							slug: "gpt-5.6-luna",
							display_name: "5.6 Luna",
							visibility: "list",
							priority: 30,
							supported_reasoning_levels: [{ effort: "high" }],
						},
						{
							slug: "gpt-5.6-sol",
							display_name: "5.6 Sol",
							visibility: "list",
							priority: 10,
							supported_reasoning_levels: [
								{ effort: "low" },
								{ effort: "medium" },
								{ effort: "high" },
								{ effort: "xhigh" },
							],
						},
						{
							slug: "gpt-5.6-terra",
							display_name: "5.6 Terra",
							visibility: "list",
							priority: 20,
							supported_reasoning_levels: [{ effort: "high" }],
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const t = setup({
			accounts: {
				anthropic: { type: "oauth", access: "anthropic-access", refresh: "anthropic-refresh" },
				"openai-codex-account-2": {
					type: "oauth",
					access: "codex-access",
					refresh: "codex-refresh",
					accountId: "codex-account",
				},
			},
			current: { provider: "anthropic", id: "claude-opus-4-8" },
			config: { autoDiscoverModels: true, reasoningLevel: "high" },
		});

		const registrationsBeforeStart = t.rec.registrations.length;
		await t.fire("session_start");
		const refreshedAliasRoutes = t.rec.registrations
			.slice(registrationsBeforeStart)
			.filter(
				(registration) =>
					registration.provider === "openai-codex-account-2" &&
					typeof registration.baseUrl === "string",
			);
		assert.ok(
			refreshedAliasRoutes.length > 0,
			"session startup must re-register the numbered alias after catalog refresh",
		);
		assert.ok(
			refreshedAliasRoutes.every((registration) =>
				/^http:\/\/127\.0\.0\.1:\d+\/openai-codex-account-2$/.test(
					registration.baseUrl!,
				),
			),
			"every catalog-driven alias registration must preserve the loopback route",
		);

		const alias = t.providerConfigs.get("openai-codex-account-2");
		assert.match(
			String(alias?.baseUrl),
			/^http:\/\/127\.0\.0\.1:\d+\/openai-codex-account-2$/,
			"catalog refresh must preserve the account-specific loopback route",
		);
		assert.doesNotMatch(
			String(alias?.baseUrl),
			/^https:\/\/chatgpt\.com\//,
			"the child-facing placeholder must never be sent directly to ChatGPT",
		);

		const childAuth = JSON.parse(readFileSync(AUTH, "utf8"));
		assert.equal(
			childAuth["openai-codex-account-2"]?.type,
			"api_key",
			"child-facing auth must keep the non-secret placeholder after catalog refresh",
		);
		const parentAuth = JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"));
		assert.equal(
			parentAuth["openai-codex-account-2"]?.type,
			"oauth",
			"the parent-only sidecar must retain the real OAuth credential",
		);

		const published = [readFileSync(AUTH, "utf8"), readFileSync(MODELS, "utf8")].join(
			"\n",
		);
		assert.equal(
			published.includes("codex-access"),
			false,
			"child-facing files must not contain the OAuth access token",
		);
		assert.equal(
			published.includes("codex-refresh"),
			false,
			"child-facing files must not contain the OAuth refresh token",
		);
		await t.fire("agent_start");
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");

		assert.ok(
			t.rec.setModels.includes("openai-codex-account-2/gpt-5.6-sol"),
			`new flagship must be selectable without a static extension edit: ${JSON.stringify(t.rec.setModels)}`,
		);
		assert.ok(t.rec.thinkingLevels.includes("high"));
		assert.ok(
			!t.rec.thinkingLevels.includes("xhigh"),
			"xhigh is an extreme opt-in level and must never be selected by default",
		);
		await t.fire("session_shutdown");
	},
);

test(

	"numbered Codex alias never receives a public route before its loopback proxy is ready",
	{ concurrency: false },
	async () => {
		const t = setup({
			accounts: {
				anthropic: { type: "oauth", access: "anthropic-access", refresh: "anthropic-refresh" },
				"openai-codex-account-2": {
					type: "oauth",
					access: "codex-access",
					refresh: "codex-refresh",
					accountId: "codex-account",
				},
			},
			current: { provider: "anthropic", id: "claude-opus-4-8" },
		});

		const unsafeAliasRoutes = t.rec.registrations.filter(
			(registration) =>
				registration.provider === "openai-codex-account-2" &&
				/^https:\/\/chatgpt\.com\//.test(registration.baseUrl ?? ""),
		);
		assert.deepEqual(
			unsafeAliasRoutes,
			[],
			"a placeholder-backed numbered alias must not be registered to the public upstream before the proxy is ready",
		);

		await t.fire("session_start");
		const alias = t.providerConfigs.get("openai-codex-account-2");
		assert.match(
			String(alias?.baseUrl),
			/^http:\/\/127\.0\.0\.1:\d+\/openai-codex-account-2$/,
			"proxy startup must make the numbered alias available through its loopback route",
		);
		await t.fire("session_shutdown");
	},
);

// ---------------------------------------------------------------------------
// v1.13.0 black box: every decision is recorded so real bugs become reproducible
// ---------------------------------------------------------------------------

test("a real failover writes a structured switch + assistant_error to the debug log", async () => {
	rmSync(DEBUG_LOG, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const events = readDebugLog();
	const classified = events.find((e) => e.kind === "assistant_error");
	assert.equal(
		classified?.classified,
		"limit",
		"the error is logged and classified",
	);
	const sw = events.find((e) => e.kind === "switch");
	assert.ok(sw, "the actual account switch is recorded");
	assert.match(
		String(sw?.to),
		/openai-codex-account-2/,
		"the log captures which account it switched to",
	);
});

test("the debug log never contains token-like material (defensive redaction)", async () => {
	rmSync(DEBUG_LOG, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	// An error string that embeds a JWT/token-shaped blob must be redacted in the log.
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"429 rate limit; token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payloadpayloadpayload.sigsigsig",
	);
	const raw = (() => {
		try {
			return readFileSync(DEBUG_LOG, "utf8");
		} catch {
			return "";
		}
	})();
	assert.ok(raw.length > 0, "something was logged");
	assert.ok(
		!/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\.payloadpayloadpayload/.test(raw),
		"the JWT-shaped blob is redacted, never written verbatim",
	);
	assert.ok(raw.includes("«redacted»"), "redaction marker is present");
});

test("/multi-account log shows recent events and reports the file path", async () => {
	rmSync(DEBUG_LOG, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	t.rec.notifies.length = 0;
	await t.command("log 20");
	assert.ok(
		t.rec.notifies.some(
			(n) => /debug log/i.test(n) && /switch|assistant_error/.test(n),
		),
		"the log command surfaces the recorded events to the user",
	);
});

test("/multi-account log off then on toggles recording without crashing", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.command("log off");
	rmSync(DEBUG_LOG, { force: true });
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(
		readDebugLog().length,
		0,
		"with logging off, no events are written",
	);
	await t.command("log on");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(readDebugLog().length > 0, "with logging on again, events resume");
});

// ---------------------------------------------------------------------------
// v1.13.6 regression tests:
//  - API-key providers: repeated same-key 401s eventually invalidate (was an
//    infinite 1-minute cooldown loop because same-hash failures never advanced
//    toward the kill threshold).
//  - Re-login (credential change) clears stale authFailures tracking for accounts
//    on transient cooldown (not just invalidated ones).
// ---------------------------------------------------------------------------

test("api_key provider: repeated same-key 401s eventually invalidate (no infinite loop)", async () => {
	const accounts = {
		ollama: { type: "api_key", key: "dead-key" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "ollama", id: "glm-5.2:cloud" },
		config: {
			autoContinue: false,
			autoDiscover: true,
			fallbacks: ["ollama", "anthropic"],
		},
	});
	// First 401: transient cooldown, not invalidated.
	t.setCurrent("ollama", "glm-5.2:cloud");
	await t.fire("agent_start");
	await finishError(t, "ollama", "glm-5.2:cloud", "401 Unauthorized");
	assert.ok(
		!t.readState().invalidatedByProvider?.ollama,
		"first 401 must not invalidate an api_key provider",
	);
	// Second 401: still transient, but the same-key counter advances.
	t.setCurrent("ollama", "glm-5.2:cloud");
	await t.fire("agent_start");
	await finishError(t, "ollama", "glm-5.2:cloud", "401 Unauthorized");
	assert.ok(
		!t.readState().invalidatedByProvider?.ollama,
		"second 401 must not invalidate yet",
	);
	// Third 401: same key has failed MAX_SAME_KEY_AUTH_FAILURES times → invalidate.
	t.setCurrent("ollama", "glm-5.2:cloud");
	await t.fire("agent_start");
	await finishError(t, "ollama", "glm-5.2:cloud", "401 Unauthorized");
	assert.ok(
		t.readState().invalidatedByProvider?.ollama,
		"after 3 consecutive same-key 401s, an api_key provider must be invalidated to break the loop",
	);
});

test("oauth provider: repeated same-token 401s do NOT invalidate (refresh-fault tolerant)", async () => {
	const accounts = {
		anthropic: { type: "oauth", access: "static-tok", refresh: "static-ref" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c2",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: false,
			fallbacks: ["anthropic", "openai-codex-account-2"],
		},
	});
	// 10 repeated 401s on the SAME token (same hash) — must NEVER invalidate.
	for (let i = 0; i < 10; i++) {
		t.setCurrent("anthropic", "claude-opus-4-8");
		await t.fire("agent_start");
		await finishError(t, "anthropic", "claude-opus-4-8", "401 Unauthorized");
	}
	assert.ok(
		!t.readState().invalidatedByProvider?.anthropic,
		"same-hash 401s on an OAuth provider must not invalidate (refresh-fault, not revoked)",
	);
});

test("re-login with new credentials clears stale authFailures for transient-cooldown accounts", async () => {
	const accounts = {
		ollama: { type: "api_key", key: "old-key" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "ollama", id: "glm-5.2:cloud" },
		config: {
			autoContinue: false,
			autoDiscover: true,
			fallbacks: ["ollama", "anthropic"],
		},
	});
	// Trigger two 401s to build up a same-key failure streak.
	for (let i = 0; i < 2; i++) {
		t.setCurrent("ollama", "glm-5.2:cloud");
		await t.fire("agent_start");
		await finishError(t, "ollama", "glm-5.2:cloud", "401 Unauthorized");
	}
	assert.ok(!t.readState().invalidatedByProvider?.ollama);
	// Simulate re-login: write new credentials to auth.json.
	writeFileSync(
		AUTH,
		JSON.stringify({
			ollama: { type: "api_key", key: "new-valid-key" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		}),
	);
	// Trigger refreshDiscovery via session_start (detects auth.json mtime change).
	await t.fire("session_start", { reason: "startup" });
	// After re-login, the stale authFailures entry must be cleared. A single new 401
	// should NOT immediately invalidate (the counter starts fresh).
	t.setCurrent("ollama", "glm-5.2:cloud");
	await t.fire("agent_start");
	await finishError(t, "ollama", "glm-5.2:cloud", "401 Unauthorized");
	assert.ok(
		!t.readState().invalidatedByProvider?.ollama,
		"after re-login, a single 401 must not invalidate — stale same-key counter was cleared",
	);
});

// ---------------------------------------------------------------------------
// Interrupted-turn preservation across a real failover
// ---------------------------------------------------------------------------

test("the turn that triggered the failover survives into the account that takes over", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { autoDiscover: true, fallbacks: ["ollama"] },
	});
	await t.fire("agent_start");
	// A turn that got real work done before the quota wall hit mid tool-batch.
	const interrupted = {
		role: "assistant",
		provider: "openai-codex",
		model: "gpt-5.5",
		stopReason: "error",
		errorMessage: "Codex error: The usage limit has been reached",
		timestamp: messageTimestamp++,
		content: [
			{ type: "thinking", thinking: "Schema first, then the seed." },
			{ type: "text", text: "Applied migration 0042." },
			{
				type: "toolCall",
				id: "call_seed",
				name: "bash",
				arguments: { command: "npm run db:seed" },
			},
		],
	};
	await t.fire("message_end", { message: interrupted });
	t.setIdle(true);
	await t.fire("agent_end", { messages: [interrupted] });
	assert.ok(t.rec.setModels.length > 0, "the account must actually have switched");

	// The next request on the account we switched TO goes through the context hook.
	const result = await t.fire("context", {
		messages: [
			{ role: "user", content: [{ type: "text", text: "migrate + seed" }], timestamp: 1 },
			interrupted,
		],
	});
	assert.ok(result?.messages, "the hook must rewrite the transcript");
	assert.equal(
		result.messages.some((m: any) => m.role === "assistant"),
		false,
		"nothing may be left for pi-ai to drop",
	);
	const handoff = JSON.stringify(result.messages);
	assert.ok(handoff.includes("Schema first, then the seed."), "reasoning survives");
	assert.ok(handoff.includes("Applied migration 0042."), "output survives");
	assert.ok(handoff.includes("npm run db:seed"), "the unfinished tool call survives");
	assert.ok(
		handoff.includes("result: NONE"),
		"the account taking over must be told which call never returned",
	);
});

test("preserveInterruptedContext: false restores the old drop-everything behaviour", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { autoDiscover: true, preserveInterruptedContext: false },
	});
	const result = await t.fire("context", {
		messages: [
			{
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-5.5",
				stopReason: "error",
				content: [{ type: "text", text: "work" }],
				timestamp: messageTimestamp++,
			},
		],
	});
	assert.equal(result, undefined, "opted out: the transcript must pass through untouched");
});

// ---------------------------------------------------------------------------
// Auto-continue on hosts without pi.continueAgent (0.80.3+)
// ---------------------------------------------------------------------------

test("a same-account pending resume auto-continues on a host without pi.continueAgent", async () => {
	// The regression: `currentPromptSwitch` is set only when we ROTATE accounts. A transient
	// overload deliberately retries the SAME account, so there is no switch record — and the
	// injection fallback used to require one. On every build since pi-coding-agent 0.80.3
	// (where continueAgent was removed) that combination silently refused to continue and told
	// the user "this Pi build cannot auto-resume", leaving them to re-send the prompt by hand.
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "codex-2",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { transientCooldownMs: 500, pendingPollMs: 200 },
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Codex err: Our servers are currently overloaded. Please try again later.",
	);
	assert.ok(
		t.readState().pendingFrom && t.readState().pendingReason,
		"pending retry must be armed",
	);
	await wait(1300);
	assert.equal(
		t.rec.setModels.length,
		0,
		"a transient overload must still not rotate accounts",
	);
	assert.equal(
		t.rec.sent.length,
		1,
		"without continueAgent the continuation prompt MUST be injected instead of stalling",
	);
	assert.equal(
		t.rec.sent[0].options?.deliverAs,
		"followUp",
		"the injection must queue behind the current turn, never be rejected as 'already processing'",
	);
	assert.match(String(t.rec.sent[0].prompt), /retrying .*no account or model switch occurred/i);
	assert.doesNotMatch(String(t.rec.sent[0].prompt), /switched to .* after .*\/gpt-5\.5/i);
});

test("one Pi window never resumes another window's pending task", async () => {
	const provider = "openai-codex-account-2";
	const t = setup({
		accounts: {
			[provider]: {
				type: "oauth",
				access: "b",
				refresh: "br",
				accountId: "codex-2",
			},
		},
		current: { provider, id: "gpt-5.5" },
		config: { transientCooldownMs: 500, pendingPollMs: 200 },
		omitContinueAgent: true,
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			invalidatedByProvider: {},
			lastProbeAtByProvider: {},
			pendingFrom: "anthropic/claude-opus-5",
			pendingReason: "another window's task",
			pendingSince: Date.now(),
			pendingOwner: "some-other-live-session",
		},
	});
	await t.fire("session_start");
	await finishError(t, provider, "gpt-5.5", "500 server error");
	await wait(1300);

	assert.equal(t.rec.sent.length, 1, "this session's own retry must still run");
	assert.match(String(t.rec.sent[0].prompt), new RegExp(provider));
	assert.doesNotMatch(String(t.rec.sent[0].prompt), /another window|anthropic/);
	assert.equal(
		t.readState().pendingOwner,
		"some-other-live-session",
		"the shared diagnostic marker remains owned by the other window",
	);
	await t.fire("session_shutdown");
});

test("repeated 500s on an automatic same-model retry trip the breaker instead of looping eight times", async () => {
	const provider = "openai-codex-account-2";
	const error = "500 server error";
	const t = setup({
		accounts: {
			[provider]: {
				type: "oauth",
				access: "b",
				refresh: "br",
				accountId: "codex-2",
			},
		},
		current: { provider, id: "gpt-5.5" },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	await finishError(t, provider, "gpt-5.5", error);

	for (let attempt = 0; attempt < 3; attempt++) {
		// A busy CI runner can miss the 100 ms margin above the 1 s wake floor.
		const deadline = performance.now() + 5000;
		while (t.rec.sent.length === attempt && performance.now() < deadline) await wait(25);
		assert.equal(t.rec.sent.length, attempt + 1, "one extension retry per recovery attempt");
		await t.fire("before_agent_start", {});
		await finishError(t, provider, "gpt-5.5", error);
	}

	assert.ok(
		t.rec.notifies.some((message) => /safe mode|pausing auto-continue/i.test(message)),
		"three failed retries must visibly stop automatic continuation",
	);
	assert.equal(t.readState().pendingFrom, undefined, "the breaker must leave no wake armed");
	await wait(1100);
	assert.equal(t.rec.sent.length, 3, "no fourth synthetic user prompt may be injected");
	await t.fire("session_shutdown");
});

test("a blocked continuation records why, instead of failing silently", async () => {
	// Every refusal used to be silent, so a session that stopped continuing by itself left
	// nothing in the debug log to explain it — the visible warning blamed the Pi build even
	// when the real cause was a spent auto-continue budget or a disabled autoContinue.
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "codex-2",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: {
			transientCooldownMs: 500,
			pendingPollMs: 200,
			autoContinue: false,
		},
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Codex err: Our servers are currently overloaded. Please try again later.",
	);
	await wait(1300);
	assert.equal(t.rec.sent.length, 0, "autoContinue: false must not inject");
	const log = readFileSync(join(AGENT_DIR, "provider-failover-debug.log"), "utf8");
	assert.ok(
		!log.includes("continuation_injection_blocked") ||
			/"reason":"autoContinue disabled"/.test(log),
		"if a refusal is logged at all it must name the real reason, never a generic failure",
	);
});

// ---------------------------------------------------------------------------
// Verify, don't predict: a provider's forecast never parks an account
// ---------------------------------------------------------------------------

test("a month-long quota forecast cannot park an account past the recheck ceiling", async () => {
	// Providers reset quota windows early and unannounced, and resize the windows themselves, so
	// "used 100%, resets in 29 days" is a forecast about the future — not evidence. Before the
	// ceiling it was treated as authoritative ground truth REGARDLESS of snapshot age, so a single
	// stale reading could park an account for weeks and the work simply waited. Now the forecast
	// only orders the queue; the account is asked again within maxRecheckIntervalMs and answers
	// for itself. (A refused request costs no tokens, so asking is close to free.)
	const now = Date.now();
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "codex-2",
		},
		"openai-codex-account-6": {
			type: "oauth",
			access: "f",
			refresh: "fr",
			accountId: "codex-6",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		// Ceiling squeezed to sub-second so the test asserts the mechanism, not the clock.
		config: { maxRecheckIntervalMs: 700, pendingPollMs: 150 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-6": {
					provider: "openai-codex-account-6",
					family: "codex",
					fetchedAt: now,
					primary: {
						usedPercent: 100,
						resetAt: now + 29 * 24 * 60 * 60 * 1000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"You have hit your ChatGPT usage limit (free plan). Try again in ~41762 min.",
	);
	// account-6 is the only other account and its forecast says "29 days". The work must still
	// reach it once the ceiling elapses, instead of waiting out a prediction.
	await wait(1500);
	assert.ok(
		t.rec.setModels.some((target: string) =>
			target.startsWith("openai-codex-account-6/"),
		),
		`a forecast must not park an account past the ceiling; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("once the recheck ceiling elapses, an untried account still outranks one that refused", async () => {
	// The ceiling deliberately puts a refused account BACK in the candidate pool. Ordering is then
	// the only thing keeping us off it: rotation position alone would send us straight back to the
	// account that just said "usage limit reached", get the same refusal, and loop between spent
	// accounts while a never-tried one sat further down the ring.
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "codex-2",
		},
		"openai-codex-account-6": {
			type: "oauth",
			access: "f",
			refresh: "fr",
			accountId: "codex-6",
		},
		"openai-codex-account-7": {
			type: "oauth",
			access: "g",
			refresh: "gr",
			accountId: "codex-7",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-7", id: "gpt-5.5" },
		// Squeezed so the ceiling elapses inside the test rather than in ten minutes.
		config: { autoDiscover: true, maxRecheckIntervalMs: 300 },
	});
	await t.fire("session_start");
	// account-2 refuses. It is not the account we are on, so it earns no anti-ping-pong credit.
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"You have hit your ChatGPT usage limit (free plan). Try again in ~41762 min.",
	);
	// Let its (ceiling-capped) cooldown lapse: account-2 is selectable again on paper.
	await wait(600);
	const before = t.rec.setModels.length;
	t.setCurrent("openai-codex-account-7", "gpt-5.5");
	await finishError(
		t,
		"openai-codex-account-7",
		"gpt-5.5",
		"You have hit your ChatGPT usage limit (free plan). Try again in ~43190 min.",
	);
	const landed = t.rec.setModels.slice(before);
	assert.ok(landed.length > 0, "the refusal must move us somewhere");
	assert.ok(
		landed[0].startsWith("openai-codex-account-6/"),
		`the never-tried account must win over the one that refused moments ago (went to ${landed[0]})`,
	);
});

test("reasoningLevel: max is honoured instead of being silently dropped to auto", async () => {
	// Issue #15, second half: adding `max` to the catalog is not enough. The config parser
	// enumerated the accepted levels and stopped at `xhigh`, so `reasoningLevel: "max"` fell
	// through to "auto" — the level was never forced, and nothing said why.
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "low",
		config: { reasoningLevel: "max" }, // opt-in override, same as any other explicit level
	});

	await t.fire("session_start");
	await t.fire("agent_start");

	assert.equal(
		t.thinkingLevel(),
		"max",
		"an explicitly configured max must be applied, not discarded as unknown",
	);
});

test("max survives a switch through a weaker model, exactly like every other level", async () => {
	// Guarantee #22 ("your thinking level is yours") must hold for the newly-accepted level too:
	// a weaker fallback model's clamp is restored, never adopted as the new intent.
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "max",
		// The codex account tops out at high — Pi clamps max down to high there.
		thinkingCaps: { "openai-codex-account-2": "high" },
	});

	await t.fire("session_start");
	await t.fire("agent_start");
	assert.equal(t.thinkingLevel(), "max");

	await t.command("next"); // → codex, where max is clamped to high
	assert.equal(t.thinkingLevel(), "high", "the host clamp is expected here");

	await t.fire("agent_start");
	await t.command("next"); // → back to a model that supports max
	assert.equal(
		t.thinkingLevel(),
		"max",
		`max must return once a capable model is back: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
	assert.ok(
		!t.rec.thinkingLevels.includes("high"),
		`the extension must never ASK for the clamped level: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
});

test("a startup model switch must not adopt the host's clamped level as the user's intent", async () => {
	// Real incident, 2026-09-11: the session came up on a provider whose map hides levels, the
	// host applied its own default shortly after the switch, and the session was left at `low`
	// while the state file still recorded that the user had chosen `max`. The extension adopted
	// the host value as the new intent on the FIRST turn (where there was no intent yet to
	// compare against) and never restored `max` — the user found it 58 minutes later.
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		// By the time the first turn starts, the host has already clamped the level.
		thinkingLevel: "low",
		seedState: {
			stateVersion: 5,
			lastUserThinkingLevel: "max",
			lastSwitches: [],
		},
	});

	await t.fire("session_start");
	await t.fire("agent_start");

	assert.equal(
		t.thinkingLevel(),
		"max",
		"the remembered user intent must be restored, not replaced by the host's clamp",
	);
	assert.ok(
		!t.rec.thinkingLevels.includes("low"),
		`the extension must never ASK for the clamped level: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
});


// ---------------------------------------------------------------------------
// A refusal outranks the quota meter (issue: bounced back onto a spent account)
// ---------------------------------------------------------------------------

test("the FIRST refusal already benches an account whose usage meter claims headroom", async () => {
	// Real report: seven Codex accounts, six at 100% and one reading 98%. The 98% account was
	// picked, greeted the user, then refused the first real request with "You have hit your
	// ChatGPT usage limit (free plan)". It was benched — and the very next usage refresh saw
	// 98% (< 100%), decided the account was free, wiped the cooldown, and rotation walked
	// straight back onto it. The loop only broke on the SECOND refusal.
	//
	// One refusal is already proof. A used-percentage is a forecast about a quota window that
	// cannot see this account's real (session/plan) limit; a refusal is an observation that just
	// happened. The observation must win the first time, not the second.
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				anthropic: {
					provider: "anthropic",
					family: "anthropic",
					fetchedAt: now,
					// The exact shape that caused it: just short of the cap, so the meter says "free".
					primary: { usedPercent: 98, resetAt: now + 5 * 60 * 60 * 1000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");

	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"You have hit your ChatGPT usage limit (free plan). Try again in ~41615 min.",
	);
	// Let the usage reconciliation run: this is where the 98% reading used to clear the bench.
	await wait(260);

	const until = t.readState().exhaustedUntilByProvider?.anthropic;
	assert.ok(
		typeof until === "number" && until > Date.now() + 60_000,
		`one refusal must bench the account for a real interval, got ${JSON.stringify(until)}`,
	);
});

test("a distrusted usage meter survives a restart instead of re-opening the loop", async () => {
	// The distrust flag lived only in memory. Every new Pi session started believing the meter
	// again, so a spent account was re-selected once per session — which is why this kept
	// recurring all day rather than settling after the first two refusals.
	const now = Date.now();
	const seedState = {
		stateVersion: 5,
		exhaustedUntilByProvider: {},
		exhaustedUntilByModel: {},
		lastProbeAtByProvider: {},
		invalidatedByProvider: {},
		usageByProvider: {
			anthropic: {
				provider: "anthropic",
				family: "anthropic",
				fetchedAt: now,
				primary: { usedPercent: 98, resetAt: now + 5 * 60 * 60 * 1000 },
			},
		},
		lastSwitches: [],
	};

	const first = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState,
	});
	await first.fire("session_start");
	await finishError(
		first,
		"anthropic",
		"claude-opus-4-8",
		"You have hit your ChatGPT usage limit (free plan). Try again in ~41615 min.",
	);
	await wait(120);

	const carried = first.readState();
	assert.ok(
		carried.usageUntrustedUntilByProvider?.anthropic > Date.now(),
		"the proof that this account's meter lies must be written down, not held in memory",
	);

	// A brand-new session reads that state back.
	const second = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState: carried,
	});
	await second.fire("session_start");
	await wait(260);

	const until = second.readState().exhaustedUntilByProvider?.anthropic;
	assert.ok(
		typeof until === "number" && until > Date.now() + 60_000,
		`a restart must not re-trust a meter already proven wrong, got ${JSON.stringify(until)}`,
	);
});

test("a real success re-trusts the meter and clears the bench", async () => {
	// The distrust must not be permanent: the account genuinely recovering has to be able to
	// undo it, otherwise a spent account would never come back.
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageUntrustedUntilByProvider: { anthropic: now + 30 * 60 * 1000 },
			usageByProvider: {
				anthropic: {
					provider: "anthropic",
					family: "anthropic",
					fetchedAt: now,
					primary: { usedPercent: 98, resetAt: now + 5 * 60 * 60 * 1000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	const ok = {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		provider: "anthropic",
		model: "claude-opus-4-8",
		stopReason: "end_turn",
		timestamp: messageTimestamp++,
	};
	await t.fire("message_end", { message: ok });
	t.setIdle(true);
	await t.fire("agent_end", { messages: [ok] });
	await wait(80);

	const state = t.readState();
	assert.ok(
		!(state.usageUntrustedUntilByProvider?.anthropic > Date.now()),
		"a successful response proves the account works and must restore trust",
	);
	assert.ok(
		state.exhaustedUntilByProvider?.anthropic === undefined,
		"and it must not stay benched",
	);
});

test("a bare throttle with no stated horizon still defers to the usage meter", async () => {
	// The narrow half of the same rule. When the provider says only "429 rate limit" it has made
	// no claim about when the account returns, so the meter remains the better evidence and an
	// account whose window is genuinely empty must not be benched.
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				anthropic: {
					provider: "anthropic",
					family: "anthropic",
					fetchedAt: now,
					primary: { usedPercent: 0, resetAt: now - 1_000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	await wait(120);

	assert.ok(
		!(t.readState().usageUntrustedUntilByProvider?.anthropic > Date.now()),
		"a horizon-free throttle is not evidence that the meter is lying",
	);
});

// ---------------------------------------------------------------------------
// Manual selection: it must hold, and it must say where it put you
// ---------------------------------------------------------------------------

test("a manually chosen account survives the preflight for one attempt", async () => {
	// `next` deliberately ignores cooldowns, because the quota bookkeeping is a guess and trying
	// the account is the only way to prove the guess wrong. But the preflight that runs on the
	// user's very next message re-applied that same bookkeeping and moved them off — so the
	// override held only until it was used, which is exactly when it mattered. One attempt must
	// go where the user asked; ordinary failover takes over from there.
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.command("next");
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);

	const before = t.rec.setModels.length;
	await t.input("do the thing");

	assert.equal(
		t.rec.setModels.length,
		before,
		`the preflight must not undo an explicit choice; it moved to ${t.rec.setModels.slice(before).join(", ")}`,
	);
});

test("the manual reprieve is spent after one attempt", async () => {
	// It is one attempt, not a permanent pin: once the chosen account has had its chance, normal
	// routing resumes, otherwise a user could strand themselves on a genuinely dead account.
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.command("next");
	await t.input("first");
	const before = t.rec.setModels.length;
	await t.input("second");

	assert.ok(
		t.rec.setModels.length > before,
		"the second attempt must fall back to normal routing",
	);
});

test("next says where it landed and whether that account is believed spent", async () => {
	// It used to switch silently onto a cooled account and then be silently moved off it, so the
	// user saw two switches and ended up somewhere they never chose. Saying it plainly costs
	// nothing and removes the whole confusion.
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.command("next");

	const said = t.rec.notifies.join("\n");
	assert.match(said, /openai-codex-account-2/, "it must name the account it chose");
	assert.match(
		said,
		/spent|cooling|cooldown/i,
		`and admit that account is believed spent; said: ${said}`,
	);
});

test("status shows how to switch to a specific account, not just next", async () => {
	// The direct switch existed all along but was buried mid-way through one dense pipe-separated
	// line of eighteen commands, so the only discoverable way to reach a chosen account was
	// pressing `next` repeatedly until it came round.
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	await t.command("status");

	const said = t.rec.notifies.join("\n");
	assert.match(
		said,
		/switch <provider>.*openai-codex-account-2|switch openai-codex-account-2/,
		`status must show a usable switch example; said: ${said}`,
	);
});

test("accounts lists provider identity, quota and routing state without credentials", async () => {
	const now = Date.now();
	const accounts: Account = {
		anthropic: { type: "oauth", access: "anthropic-secret", refresh: "anthropic-refresh" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "codex-secret",
			refresh: "codex-refresh",
			accountId: "workspace-safe-id",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {
				"openai-codex-account-2": now + 30 * 60_000,
			},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					account: "alice@example.com",
					plan: "plus",
					serviceable: false,
					primary: {
						usedPercent: 20,
						resetAt: now + 60 * 60_000,
						windowSeconds: 18_000,
					},
					secondary: {
						usedPercent: 50,
						resetAt: now + 2 * 86_400_000,
						windowSeconds: 604_800,
					},
				},
			},
			lastSwitches: [],
		},
	});

	await t.command("accounts");
	const table = t.rec.notifies.at(-1) ?? "";
	assert.match(table, /Slot\s+Alias\s+Account\s+Plan\s+Primary left\s+Reset\s+Secondary left\s+Reset\s+Tertiary left\s+Reset\s+Observed\s+Quota estimate\s+Status/);
	assert.match(table, /Earliest known quota recovery: unknown/);
	assert.match(table, /openai-codex-account-2\s+alice\s+alice@example\.com\s+plus/);
	assert.match(table, /5h 80%/);
	assert.match(table, /7d 50%/);
	assert.match(table, /retry backoff \d+m.*recheck, not recovery/);
	assert.match(table, /\banthropic\b[\s\S]*eligible.*unverified/);
	assert.doesNotMatch(table, /anthropic-secret|anthropic-refresh|codex-secret|codex-refresh|workspace-safe-id/);
});

test("accounts overview separates quota estimates from checks and waits for every exhausted window", async () => {
	const now = Date.now();
	const t = setup({
		accounts: { anthropic: { type: "oauth", access: "overview-token", refresh: "overview-refresh" } },
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5, exhaustedUntilByProvider: {}, exhaustedUntilByModel: {},
			lastProbeAtByProvider: {}, invalidatedByProvider: {}, lastSwitches: [],
			usageByProvider: { anthropic: {
				provider: "anthropic", family: "anthropic", fetchedAt: now,
				primary: { usedPercent: 100, resetAt: now + 30 * 60_000, windowSeconds: 18_000 },
				secondary: { usedPercent: 100, resetAt: now + 120 * 60_000, windowSeconds: 604_800 },
			} },
		},
	});
	await t.command("accounts");
	const table = t.rec.notifies.at(-1) ?? "";
	assert.match(table, /Earliest known quota recovery: anthropic in ~2h/);
	assert.match(table, /not guaranteed availability/);
	assert.match(table, /fresh/);
	assert.equal(t.rec.setModels.length, 0, "rendering must not switch models");
});

for (const scenario of ["stale", "passed", "cursor", "excluded", "healthy", "contradictory"] as const) {
	test(`accounts does not promise recovery from ${scenario} evidence`, async () => {
		const now = Date.now();
		const provider = scenario === "cursor" ? "cursor" : "anthropic";
		const t = setup({
			accounts: { [provider]: { type: "oauth", access: "overview-token", refresh: "overview-refresh" } },
			current: { provider, id: scenario === "cursor" ? "composer-2" : "claude-opus-4-8" },
			config: { showUsage: false, ...(scenario === "excluded" ? { excludedProviders: [provider] } : {}) },
			seedState: {
				stateVersion: 5, exhaustedUntilByProvider: {}, exhaustedUntilByModel: {},
				lastProbeAtByProvider: {}, invalidatedByProvider: {}, lastSwitches: [],
				usageByProvider: { [provider]: {
					provider, family: scenario === "cursor" ? "cursor" : "anthropic",
					fetchedAt: now - (scenario === "stale" ? 86_400_000 : 0),
					...(scenario === "contradictory" ? { serviceable: true } : {}),
					primary: { usedPercent: scenario === "healthy" ? 10 : 100,
						resetAt: now + (scenario === "passed" ? -60_000 : 3_600_000), windowSeconds: 18_000 },
				} },
			},
		});
		const originalFetch = globalThis.fetch;
		let requests = 0;
		globalThis.fetch = (async () => { requests++; throw new Error("overview must be cache-only"); }) as typeof fetch;
		try {
			await t.command("accounts");
			const table = t.rec.notifies.at(-1) ?? "";
			assert.match(table, /Earliest known quota recovery: unknown/);
			if (scenario === "stale") assert.match(table, /stale/);
			if (scenario === "passed") assert.match(table, /passed; refresh/);
			assert.equal(requests, 0);
			assert.equal(t.rec.setModels.length, 0);
		} finally { globalThis.fetch = originalFetch; }
	});
}

test("accounts refresh explicitly loads every supported account while the footer is disabled", async () => {
	const originalFetch = globalThis.fetch;
	let authorization = "";
	globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		authorization = new Headers(init?.headers).get("Authorization") ?? "";
		return new Response(
			JSON.stringify({
				plan_type: "plus",
				email: "bob@example.com",
				rate_limit: {
					allowed: true,
					primary_window: {
						used_percent: 25,
						limit_window_seconds: 18_000,
						reset_at: Math.floor(Date.now() / 1000) + 3600,
					},
				},
			}),
			{ status: 200 },
		);
	}) as typeof fetch;
	try {
		const t = setup({
			accounts: {
				"openai-codex": {
					type: "oauth",
					access: "refresh-only-secret",
					refresh: "refresh-only-token",
					accountId: "workspace-id",
				},
			},
			current: { provider: "openai-codex", id: "gpt-5.5" },
			config: { showUsage: false },
		});
		await t.command("accounts refresh");
		const table = t.rec.notifies.at(-1) ?? "";
		assert.equal(authorization, "Bearer refresh-only-secret");
		assert.match(table, /bob\s+bob@example\.com\s+plus/);
		assert.match(table, /5h 75%/);
		assert.doesNotMatch(table, /refresh-only-secret|refresh-only-token|workspace-id/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

// ---------------------------------------------------------------------------
// Providers outside the five specially-managed families
// ---------------------------------------------------------------------------

const MIXED_ACCOUNTS: Account = {
	anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
	zai: { type: "api_key", key: "zai-key" },
	"kimi-coding": { type: "api_key", key: "kimi-key" },
};

test("a provider outside the known families still joins the rotation", async () => {
	// Rotation membership required a provider to be recognised as one of five families by name,
	// and everything else was dropped by a single `continue` — silently, with no mention in
	// status. On a real machine that meant six of fourteen logged-in accounts, and roughly four
	// hundred models, sat unused while the managed accounts burned out one by one.
	const t = setup({
		accounts: MIXED_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"You have hit your usage limit. Try again in ~600 min.",
	);

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith("zai/") || target.startsWith("kimi-coding/")),
		`an unmanaged account must be a usable destination; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("an unmanaged provider can be selected by name", async () => {
	const t = setup({
		accounts: MIXED_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("switch zai");

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith("zai/")),
		`switch must reach an unmanaged provider; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("status names the unmanaged providers instead of hiding them", async () => {
	// The silent drop was the worst part: nothing anywhere said these accounts existed but were
	// not being used, so there was no way to notice from inside the tool.
	const t = setup({
		accounts: MIXED_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("status");

	const said = t.rec.notifies.join("\n");
	assert.match(said, /zai/, `status must list unmanaged rotation members; said: ${said}`);
	assert.match(
		said,
		/no quota tracking|without quota|no usage/i,
		`and be honest that their quota is not tracked; said: ${said}`,
	);
});

test("unmanaged providers can be switched off", async () => {
	// Someone paying per token on a plain API key may deliberately not want background failover
	// spending it, so the new behaviour has an off switch.
	const t = setup({
		accounts: MIXED_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { includeOtherProviders: false },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"You have hit your usage limit. Try again in ~600 min.",
	);

	// kimi-coding is a specially-managed family now, so it is NOT what this switch governs —
	// only the accounts we cannot measure are.
	assert.ok(
		!t.rec.setModels.some((target: string) => target.startsWith("zai/")),
		`opting out must keep unmanaged accounts unused; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("a specially-managed family is still preferred over an unmanaged provider", async () => {
	// Managed accounts have quota telemetry, OAuth refresh and live catalogs; unmanaged ones are
	// a blind spend. They belong at the end of the ring, not ahead of an account we can measure.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			zai: { type: "api_key", key: "zai-key" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"You have hit your usage limit. Try again in ~600 min.",
	);

	assert.ok(
		t.rec.setModels[0]?.startsWith("openai-codex-account-2/"),
		`a measurable account must win; went to ${t.rec.setModels[0]}`,
	);
});

test("registering the Ollama base provider must not narrow the user's own model list", async () => {
	// The base registration exists because a placeholder apiKey in models.json can stop Pi
	// exposing the provider at all. But it called registerProvider with only the one built-in tag,
	// which REPLACED a models.json that configured six — so a user running six Ollama cloud models
	// could reach exactly the one written into this extension. Ollama and Qwen are the only two
	// families whose model list still comes from an array in this file; Anthropic and Codex were
	// taught to learn from the host precisely so a new generation needs no release.
	writeFileSync(
		join(AGENT_DIR, "models.json"),
		JSON.stringify({
			providers: {
				ollama: {
					api: "openai-completions",
					models: [
						{ id: "glm-5.2:cloud" },
						{ id: "qwen3.5:cloud" },
						{ id: "deepseek-v4-flash:cloud" },
						{ id: "image-gen", type: "image", api: "openai-images", marker: "keep-image" },
						{ id: "content-safety", type: "classifier", api: "openai-classifier", marker: "keep-classifier" },
					],
				},
			},
		}),
		{ mode: 0o600 },
	);
	try {
		const t = setup({
			accounts: {
				anthropic: { type: "oauth", access: "a", refresh: "r" },
				ollama: { type: "api_key", key: "ollama-base-key" },
			},
			config: { includeOllama: true },
		});
		await t.fire("session_start");

		const models = t.ctx.modelRegistry
			.getAll()
			.filter((model: any) => model.provider === "ollama")
			.map((model: any) => model.id);
		for (const expected of ["glm-5.2:cloud", "qwen3.5:cloud", "deepseek-v4-flash:cloud"]) {
			assert.ok(
				models.includes(expected),
				`a configured model must survive registration; got ${JSON.stringify(models)}`,
			);
		}
		const registered = t.providerConfigs.get("ollama")?.models ?? [];
		assert.equal(
			registered.find((model: any) => model.id === "image-gen")?.marker,
			"keep-image",
			"Pi 0.99 image model definitions must remain operation-typed",
		);
		assert.equal(
			registered.find((model: any) => model.id === "content-safety")?.marker,
			"keep-classifier",
			"Pi 0.99 classifier model definitions must remain operation-typed",
		);
	} finally {
		rmSync(join(AGENT_DIR, "models.json"), { force: true });
	}
});

test("a catalog sync remains public with only-active enabled, so an immediate switch shows fresh models", async () => {
	// Real-world miss (2026-08-21): Ollama was hidden by only-active holding the pre-sync list;
	// the catalog sync then replaced the live registration with kimi-k3 et al, but a manual
	// switch BEFORE the next message_start re-hidden the provider from the STALE stored copy —
	// /model showed the old six. The registry now stays public throughout sync and switch.
	writeFileSync(
		join(AGENT_DIR, "models.json"),
		JSON.stringify({
			providers: {
				ollama: {
					api: "openai-completions",
					models: [{ id: "glm-5.2:cloud" },
						{ id: "image-gen", type: "image", api: "openai-images", marker: "keep-image" }],
				},
			},
		}),
		{ mode: 0o600 },
	);
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async (input: any) => {
		const url = String(input);
		if (url.startsWith("https://ollama.com/v1/models")) {
			return new Response(
				JSON.stringify({
					object: "list",
					data: [{ id: "kimi-k3" }, { id: "glm-5.2" }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		return new Response(JSON.stringify({}), {
			status: 404,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
	try {
		const t = setup({
			accounts: {
				anthropic: { type: "oauth", access: "a", refresh: "r" },
				ollama: { type: "api_key", key: "ollama-base-key" },
			},
			current: { provider: "anthropic", id: "claude-opus-4-8" },
			config: { includeOllama: true, autoDiscoverModels: true, onlyActive: true },
		});
		await t.fire("session_start");
		// Switch immediately, without message_start. The public list must contain the synced kimi-k3.
		await t.command("switch ollama");
		const ids = t.ctx.modelRegistry
			.getAll()
			.filter((model: any) => model.provider === "ollama")
			.map((model: any) => model.id);
		assert.ok(
			ids.includes("kimi-k3"),
			`the synced catalog must survive the immediate switch; got ${JSON.stringify(ids)}`,
		);
		assert.ok(
			ids.includes("glm-5.2:cloud"),
			`configured ids must survive too; got ${JSON.stringify(ids)}`,
		);
		assert.equal(t.providerConfigs.get("ollama")?.models?.find(
			(model: any) => model.id === "image-gen",
		)?.marker, "keep-image", "catalog sync must preserve non-chat definitions too");
		await t.fire("session_shutdown");
	} finally {
		globalThis.fetch = originalFetch;
		rmSync(join(AGENT_DIR, "models.json"), { force: true });
	}
});

test("a provider Pi has no models for is marked unconfigured instead of looking healthy", async () => {
	// Joining the rotation is not the same as being usable. An account whose models Pi does not
	// know contributes no candidate at selection time, so it can never be chosen — but it was
	// listed in `Rotation` exactly like a working one, which reads as an account in service and
	// is really dead weight. It has to be named as needing configuration.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "r" },
			zai: { type: "api_key", key: "z" },
		},
		unknownProviders: ["zai"],
	});
	await t.fire("session_start");
	await t.command("status");

	const said = t.rec.notifies.join("\n");
	assert.match(
		said,
		/needs? (a )?model|unconfigured|no models/i,
		`an unusable account must say why; said: ${said}`,
	);
	assert.match(said, /zai/, "and name it");
});

// ---------------------------------------------------------------------------
// A provider that cannot serve the request at all
// ---------------------------------------------------------------------------

const OPENROUTER_402 =
	'402: {"message":"Prompt tokens limit exceeded: 38075 > 16958. To increase, visit ' +
	"https://openrouter.ai/settings/credits and upgrade to a paid account\",\"code\":402," +
	'"metadata":{"limit_source":"openrouter_credits","remedy_hint":"Add credits at ' +
	"https://openrouter.ai/settings/credits, or lower max_tokens / prompt size to fit your " +
	'remaining balance.","provider_name":null}}';

test("a 402 'out of credits' refusal is actionable, not unhandled", async () => {
	// The real-world dead end: an account whose free allowance no longer covers the request
	// refuses with 402. Nothing in the vocabulary matched it, so it classified as `unhandled` —
	// no cooldown, no failover, no message. The session sat on that provider and every single
	// user prompt produced the same 402 forever, while live accounts waited in the rotation.
	rmSync(DEBUG_LOG, { force: true });
	const t = setup({
		current: { provider: "openrouter", id: "ai21/jamba-large-1.7" },
	});
	const before = t.rec.setModels.length;
	await finishError(t, "openrouter", "ai21/jamba-large-1.7", OPENROUTER_402);

	const classified = readDebugLog()
		.filter(
			(entry) =>
				entry.kind === "assistant_error" && entry.provider === "openrouter",
		)
		.at(-1)?.classified;
	assert.equal(
		classified,
		"limit",
		"a provider stating it cannot serve the request must be understood, not shrugged at",
	);
	assert.ok(
		t.rec.setModels.length > before,
		`must move off a provider that refuses every request, got: ${t.rec.setModels.slice(before).join(", ") || "none"}`,
	);
});

test("Antigravity model quota does not bench unrelated model quotas on the same account", async () => {
 const provider = "google-antigravity", model = "gemini-4-argon-high";
 const t = setup({ accounts: { [provider]: { type: "oauth", access: "ag-token", refresh: "ag-refresh" },
  anthropic: { type: "oauth", access: "a-token", refresh: "a-refresh" } },
  current: { provider, id: model }, hostModelsByProvider: { [provider]: [model, "gemini-3.8-flash-high"] } });
 await t.fire("session_start");
 await finishError(t, provider, model, `Antigravity model quota exhausted: ${model}; no credit overage request sent`);
 const state = t.readState();
 assert.equal(state.exhaustedUntilByProvider?.[provider] ?? 0, 0);
 assert.ok((state.exhaustedUntilByModel?.[`${provider}/${model}`] ?? 0) > Date.now(), JSON.stringify({ state, switches: t.rec.setModels, notices: t.rec.notifies }));
 assert.equal(state.exhaustedUntilByModel?.[`${provider}/gemini-3.8-flash-high`] ?? 0, 0);
});

test("a provider that is out of credits is benched, so failover cannot land back on it", async () => {
	// Failing over once is not enough: openrouter was also the configured fallback target, so the
	// next switch chose it again, it refused again, and the loop closed. It has to carry a
	// cooldown like any other refusing account.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			openrouter: { type: "api_key", key: "or-key" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "openrouter", id: "ai21/jamba-large-1.7" },
	});
	await t.fire("session_start");
	await finishError(t, "openrouter", "ai21/jamba-large-1.7", OPENROUTER_402);

	assert.ok((t.readState().exhaustedUntilByProvider?.openrouter ?? 0) > Date.now() + 60 * 60_000,
		"the provider's own credit-limit metadata is account state and keeps the persisted cooldown");
	const fallback = t.ctx.model;
	assert.notEqual(fallback.provider, "openrouter");
	// Even if the short backoff has elapsed, an exhausted provider cannot return in this task.
	const realNow = Date.now;
	try {
		Date.now = () => realNow() + 120_000;
		await finishError(t, fallback.provider, fallback.id, "429 quota exceeded");
	} finally { Date.now = realNow; }
	assert.ok(
		!t.rec.setModels.some((target: string) => target.startsWith("openrouter/")),
		`and must never be chosen as the failover target; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

for (const reason of ["manual", "threshold"]) test(`verified recovery after 402 unlocks ${reason} compaction without a fresh user event`, async () => {
	const model = { provider: "deepseek", id: "deepseek-flash" };
	const t = setup({ current: model, accounts: { deepseek: { type: "api_key", key: "fixture-key" } },
		hostModelsByProvider: { deepseek: [model.id] }, config: { childProxy: false, autoContinue: false } });
	const compact = () => t.fire("session_before_compact", { reason,
		preparation: { messagesToSummarize: [], firstKeptEntryId: "e1", tokensBefore: 995713 }, signal: new AbortController().signal });
	try {
		await t.fire("after_provider_response", { status: 402, headers: {} });
		await finishError(t, model.provider, model.id, '402: {"message":"Insufficient Balance"}');
		await t.fire("after_provider_response", { status: 200, headers: {} });
		await t.fire("message_end", { message: { role: "assistant", provider: model.provider, model: model.id, stopReason: "aborted" } });
		assert.equal((await compact())?.cancel, true, "headers or cancellation do not clear refusal");
		await t.fire("session_compact_failed", { reason, aborted: true, interruption: "extension" });
		await t.fire("before_agent_start", {});
		await t.fire("message_end", { message: { role: "assistant", provider: model.provider, model: model.id,
			stopReason: reason === "manual" ? "stop" : "toolUse", timestamp: Date.now() } });
		assert.equal(await compact(), undefined, "working foreground account owns native compaction");
	} finally { await t.fire("session_shutdown"); }
});

test("unknown slot 404 plus WebSocket diagnostic must not schedule a temporary same-account retry", async () => {
	const current = { provider: "openai-codex-account-2", id: "gpt-6.3-astra" };
	const t = setup({ current });
	try {
		await t.fire("after_provider_response", { status: 404, headers: {} });
		await finishError(t, current.provider, current.id, "unknown slot\nWebSocket error");
		assert.equal(t.readState().pendingFrom, undefined);
		assert.deepEqual(t.rec.setModels, []);
		assert.ok(!t.rec.notifies.some(m => /Provider retry: temporary/.test(m)));
		assert.ok(t.rec.notifies.some(m => /rediscover/.test(m)));
	} finally { await t.fire("session_shutdown"); }
});

for (const foreign of [false, true]) test(`late OAuth slot is routable after discovery, not after restart (foreign=${foreign})`, async () => {
	const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	const port = currentSlotProxyPort();
	const blocker = foreign ? spawn(process.execPath, ["-e", `require("node:net").createServer().listen(${port}, "127.0.0.1", () => process.stdout.write("ready"))`],
		{ stdio: ["ignore", "pipe", "inherit"] }) : undefined;
	const realFetch = globalThis.fetch;
	try {
		if (blocker) await new Promise<void>((resolve, reject) => { blocker.stdout.once("data", () => resolve()); blocker.once("exit", () => reject(new Error("port occupied"))); });
		let sent = 0;
		globalThis.fetch = (async (_url, init) => {
			if (init?.method !== "POST") return new Response("{}", { status: 403 });
			sent++;
			assert.equal(new Headers(init.headers).get("authorization"), "Bearer c-tok-2");
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		await t.fire("session_start");
		const id = "openai-codex-account-2";
		const url = [...t.rec.registrations].reverse().find(r => r.provider === id && r.baseUrl)?.baseUrl!;
		assert.equal(new URL(url).hostname, "127.0.0.1");
		assert.equal(Number(new URL(url).port) === port, !foreign);
		const post = (token: string) => callProxy(url, "/codex/responses", { authorization: "Bearer " + token });
		assert.equal((await post("c-tok-2")).status, 404);
		writeFileSync(AUTH, JSON.stringify(TWO_ACCOUNTS));
		await t.command("switch " + id);
		assert.equal((await post("wrong")).status, 401);
		assert.equal((await post("c-tok-2")).status, 200);
		writeFileSync(AUTH, JSON.stringify(ONE_ACCOUNT));
		await t.fire("before_agent_start", {});
		assert.equal((await post("c-tok-2")).status, 404);
		assert.equal(sent, 1);
	} finally { globalThis.fetch = realFetch; await t.fire("session_shutdown"); blocker?.kill(); }
});

test("native model selection retries DeepSeek through both preflights despite a stale cooldown", async () => {
	const model = { provider: "deepseek", id: "deepseek-flash" };
	const t = setup({ current: model,
		accounts: { ...TWO_ACCOUNTS, deepseek: { type: "api_key", key: "fixture-key" } },
		hostModelsByProvider: { deepseek: [model.id] },
		seedCooldownsMsFromNow: { deepseek: 6 * 60 * 60 * 1000 },
		config: { childProxy: false, autoContinue: false } });
	try {
		await t.fire("model_select", { model, source: "set" });
		const before = t.rec.setModels.length;
		await t.input("retry the selected model");
		await t.fire("before_agent_start", {});
		assert.equal(t.rec.setModels.length, before, "manual native selection must reach the provider");
		assert.equal(t.ctx.model.provider, "deepseek");
		await t.fire("message_end", { message: { role: "assistant", provider: model.provider, model: model.id, stopReason: "stop", content: [{ type: "text", text: "OK" }], timestamp: Date.now() } });
		assert.equal(t.readState().exhaustedUntilByProvider?.deepseek, undefined, "successful retry clears the legacy cooldown");
	} finally { await t.fire("session_shutdown"); }
});

test("a bare unmanaged API-key 401 keeps its recoverable auth cooldown", async () => {
	const model = { provider: "deepseek", id: "deepseek-flash" };
	const t = setup({ current: model,
		accounts: { ...TWO_ACCOUNTS, deepseek: { type: "api_key", key: "fixture-key" } },
		hostModelsByProvider: { deepseek: [model.id] }, config: { childProxy: false, autoContinue: false } });
	try {
		await finishError(t, model.provider, model.id, "401 unauthorized");
		assert.equal(t.readState().invalidatedByProvider?.deepseek, undefined);
		const remaining = t.readState().exhaustedUntilByProvider.deepseek - Date.now();
		assert.ok(remaining > 0 && remaining <= 60_000);
		assert.match(t.rec.notifies.join("\n"), /authentication failed/);
	} finally { await t.fire("session_shutdown"); }
});

test("unmanaged API-key auth rejection is credential-bound, not a quota cooldown", async () => {
	const model = { provider: "deepseek", id: "deepseek-flash" };
	const accounts = { ...TWO_ACCOUNTS, deepseek: { type: "api_key", key: "fixture-old" } };
	const t = setup({ current: model, accounts, hostModelsByProvider: { deepseek: [model.id] },
		config: { childProxy: false, autoContinue: false } });
	try {
		await finishError(t, model.provider, model.id, '401: {"message":"Authentication Fails, Your api key: ****test is invalid (request_id: fixture)"}');
		assert.ok(t.readState().invalidatedByProvider?.deepseek, "auth rejection must retain the rejected credential fingerprint");
		assert.equal(t.readState().exhaustedUntilByProvider?.deepseek, undefined);
		assert.doesNotMatch(t.rec.notifies.join("\n"), /out of quota/);
		writeFileSync(AUTH, JSON.stringify({ ...accounts, deepseek: { type: "api_key", key: "fixture-new" } }));
		await t.command("refresh");
		assert.equal(t.readState().invalidatedByProvider?.deepseek, undefined, "replacement key clears auth refusal");
	} finally { await t.fire("session_shutdown"); }
});

test("a manually chosen account survives BOTH preflights of the same message", async () => {
	// Pi runs the readiness preflight twice for one user message: once on `input`, then again in
	// `before_agent_start`. The one-attempt reprieve was consumed by the first, so the second saw
	// no reprieve and moved the user off the account they had just picked by hand — the switch
	// notice read `last-moment preflight: selected account unavailable`. The reprieve covers the
	// attempt, not the first function call that happens to ask about it.
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.command("next");
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);

	const before = t.rec.setModels.length;
	await t.input("do the thing");
	await t.fire("before_agent_start", {});

	assert.equal(
		t.rec.setModels.length,
		before,
		`the explicit choice must reach the provider; it was moved to ${t.rec.setModels.slice(before).join(", ")}`,
	);
	assert.equal(
		t.ctx.model.provider,
		"openai-codex-account-2",
		"the user must still be on the account they chose",
	);
});

test("the reprieve is still spent after that one attempt", async () => {
	// The double-preflight fix must not turn the reprieve into a permanent pin: once the attempt
	// has happened, normal routing resumes so nobody is stranded on a dead account.
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.command("next");
	await t.input("first");
	await t.fire("before_agent_start", {});
	const before = t.rec.setModels.length;
	await t.input("second");

	assert.ok(
		t.rec.setModels.length > before,
		"the second message must go back to normal routing",
	);
});

test("'no account' is only said when there is no account — otherwise it says what is wrong", async () => {
	// The message claimed nothing was logged in whenever selection came up empty, which is a
	// different fact from the one that was true: accounts existed, had credentials, and even had
	// quota left — their authorization had expired. Being told "no authenticated account exists"
	// while `status` lists two accounts with quota is what makes the extension look broken rather
	// than the accounts, and it hides the one action that actually fixes it.
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	// Both accounts lose their authorization for real, exactly as an expired refresh token does.
	await finishError(t, "anthropic", "claude-opus-4-8", "invalid_grant");
	await finishError(t, "openai-codex-account-2", "gpt-5.5", "invalid_grant");
	assert.ok(
		t.readState().invalidatedByProvider?.anthropic &&
			t.readState().invalidatedByProvider?.["openai-codex-account-2"],
		"precondition: both accounts are logged in but no longer authorized",
	);

	t.rec.notifies.length = 0;
	await t.input("continue please");

	const said = t.rec.notifies.join("\n");
	assert.doesNotMatch(
		said,
		/no usable authenticated account exists/,
		`two logged-in accounts must not be reported as none; said: ${said}`,
	);
	assert.match(
		said,
		/anthropic/,
		`the accounts that need attention must be named; said: ${said}`,
	);
	assert.match(
		said,
		/openai-codex-account-2/,
		`including the one the user never switched to; said: ${said}`,
	);
	assert.match(
		said,
		/log ?in|re-?login|authoriz/i,
		`and the message must say what to do about them; said: ${said}`,
	);
});

test("a month-long 'believed spent' notice admits it is a forecast, not a month-long lockout", async () => {
	// The notice quoted the RAW forecast — "cooling down, ~678h 28m left" — while the extension's
	// own rule is to re-ask any account at least every `maxRecheckIntervalMs`. Reading that an
	// account is locked for 28 days, when it is really re-probed within hours, is what convinced
	// a user that freed-up accounts were never being picked up again.
	const now = Date.now();
	const provider = "openai-codex-account-2";
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				[provider]: {
					provider,
					family: "codex",
					fetchedAt: now,
					plan: "free",
					primary: {
						usedPercent: 100,
						resetAt: now + 28 * 24 * 60 * 60 * 1000,
						windowSeconds: 2592000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.command("next");

	const said = t.rec.notifies.join("\n");
	assert.match(said, new RegExp(provider), "it must still name the account");
	assert.match(
		said,
		/forecast|re-?check|re-?tr(y|ied)/i,
		`and must not present a quota forecast as a settled lockout; said: ${said}`,
	);
});

test("header quota refresh preserves identity without reviving an old availability verdict", async () => {
	const now = Date.now();
	const provider = "openai-codex-account-2";
	const hash = createHash("sha256").update("c-tok-2").digest("hex").slice(0, 12);
	const t = setup({ config: { showUsage: false, childProxy: false }, seedState: {
		stateVersion: 5, usageByProvider: { [provider]: {
			provider, family: "codex", credentialHash: hash, fetchedAt: now - 3600000,
			account: "fixture@example.com", plan: "pro", serviceable: true,
			primary: { usedPercent: 10, resetAt: now + 3600000 },
		} },
	} });
	await t.fire("after_provider_response", { request: { kind: "background", model: { provider, id: "gpt-5.5" } }, status: 429,
		headers: { "x-codex-primary-used-percent": "100", "x-codex-primary-reset-at": String((now + 3600000) / 1000) } });
	const snapshot = t.readState().usageByProvider[provider];
	assert.equal(snapshot.account, "fixture@example.com");
	assert.equal(snapshot.serviceable, undefined);
	assert.equal(snapshot.primary.usedPercent, 100);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 usage limit reached");
	assert.ok(!t.rec.setModels.some(target => target.startsWith(`${provider}/`)), "100% account must not be selected");
	await t.fire("session_shutdown");
});

test("an account the provider says is usable right now is used, whatever our bookkeeping predicted", async () => {
	// The exact shape of the real complaint: accounts had recovered — ChatGPT itself answered
	// `rate_limit.allowed: true, limit_reached: false` — and the extension kept skipping them,
	// because it had benched them earlier and was consulting only its own recorded cooldown and a
	// used-percentage that still read 98%. A cooldown is a guess about the future; the account
	// saying "yes" right now is not, and it has to win.
	const now = Date.now();
	const revived = "openai-codex-account-2";
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			// Benched by an earlier refusal, and its meter distrusted because of it.
			exhaustedUntilByProvider: { [revived]: now + 6 * 60 * 60 * 1000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageUntrustedUntilByProvider: { [revived]: now + 6 * 60 * 60 * 1000 },
			usageByProvider: {
				[revived]: {
					provider: revived,
					family: "codex",
					fetchedAt: now,
					plan: "free",
					serviceable: true,
					primary: {
						usedPercent: 98,
						resetAt: now + 27 * 24 * 60 * 60 * 1000,
						windowSeconds: 2592000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"429 usage limit reached",
	);

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith(`${revived}/`)),
		`the recovered account must be picked up; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("an account the provider says is blocked is not tried, even while its meter shows headroom", async () => {
	// The mirror image, and the reason this must read the verdict rather than just ignore
	// cooldowns: a free-plan account can be refused outright while its monthly window still shows
	// room. Believing the percentage there is what sent turn after turn into an account that had
	// already said no.
	const now = Date.now();
	const blocked = "openai-codex-account-2";
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			[blocked]: {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "c-tok-3",
				refresh: "c-ref-3",
				accountId: "codex-3",
			},
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				[blocked]: {
					provider: blocked,
					family: "codex",
					fetchedAt: now,
					plan: "free",
					serviceable: false,
					primary: {
						usedPercent: 40,
						resetAt: now + 27 * 24 * 60 * 60 * 1000,
						windowSeconds: 2592000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"429 usage limit reached",
	);

	assert.ok(
		!t.rec.setModels.some((target: string) => target.startsWith(`${blocked}/`)),
		`an account that already said no must be skipped; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.ok(
		t.rec.setModels.some((target: string) =>
			target.startsWith("openai-codex-account-3/"),
		),
		`and the turn must land on an account that has not; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("a provider verdict of 'usable' clears the recorded bench, it does not merely bypass it", async () => {
	// Bypassing the cooldown at selection time is not enough: the record stays on disk, keeps the
	// account looking spent in `status`, and is what the pending-resume timer waits on. When the
	// account itself says it is usable again, the bench is wrong and has to go — including the
	// distrust flag that was set when it refused, since that distrust was about the METER, and
	// the account has now spoken for itself.
	const now = Date.now();
	const revived = "openai-codex-account-2";
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { showUsage: false },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: { [revived]: now + 6 * 60 * 60 * 1000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageUntrustedUntilByProvider: { [revived]: now + 6 * 60 * 60 * 1000 },
			usageByProvider: {
				[revived]: {
					provider: revived,
					family: "codex",
					fetchedAt: now,
					plan: "free",
					serviceable: true,
					primary: {
						usedPercent: 98,
						resetAt: now + 27 * 24 * 60 * 60 * 1000,
						windowSeconds: 2592000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await t.command("status");

	const state = t.readState();
	assert.ok(
		!(state.exhaustedUntilByProvider?.[revived] > Date.now()),
		`the bench must be lifted, not just ignored; state was ${JSON.stringify(state.exhaustedUntilByProvider)}`,
	);
	assert.ok(
		!(state.usageUntrustedUntilByProvider?.[revived] > Date.now()),
		`and the meter regains trust once the account itself confirms it; state was ${JSON.stringify(state.usageUntrustedUntilByProvider)}`,
	);
});

// ---------------------------------------------------------------------------
// A newly managed family must not fall out of an existing config
// ---------------------------------------------------------------------------

test("a managed family missing from a saved providerOrder still joins the rotation", async () => {
	// `/multi-account` writes the whole config to disk, `providerOrder` included, so every
	// installed config pins the family list as it stood that day. When a provider is promoted to a
	// managed family in a later release, an existing config lists neither it (the order predates
	// it) nor lets it in as an "other" provider (it is managed now) — so an account that worked
	// yesterday silently vanishes from the ring, and `rediscover` cannot bring it back because
	// nothing is broken from discovery's point of view. Exactly what happened to kimi-coding.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"kimi-coding": { type: "api_key", key: "kimi-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			// A config written before kimi-coding became a managed family.
			providerOrder: ["anthropic", "openai-codex", "cursor", "qwen", "ollama"],
		},
	});
	await t.fire("session_start");
	await t.command("status");

	const said = t.rec.notifies.join("\n");
	const rotation = /Rotation \(\d+\): ([^\n]*)/.exec(said)?.[1] ?? "";
	assert.match(
		rotation,
		/kimi-coding/,
		`a managed account must never be dropped by an older saved order; rotation was: ${rotation}`,
	);
	assert.match(
		rotation,
		/anthropic/,
		"and the user's own ordering is still respected",
	);
});

test("an account of a family missing from providerOrder is reachable by failover", async () => {
	// Being listed is not enough — it has to actually be selectable, which is the difference
	// between a cosmetic fix and the account carrying work when everything else is spent.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"kimi-coding": { type: "api_key", key: "kimi-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			providerOrder: ["anthropic", "openai-codex", "cursor", "qwen", "ollama"],
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"429 usage limit reached",
	);

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith("kimi-coding/")),
		`the work must reach it; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("the footer says how many other accounts are ready, so 'switch to what?' has an answer", async () => {
	// The footer described the current account and stopped there. The question a person actually
	// has when an account runs dry — is there anywhere to go, and how many — had no answer
	// anywhere short of running `status` and reading fifteen lines.
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "c-tok-3",
				refresh: "c-ref-3",
				accountId: "codex-3",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { showUsage: true },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					plan: "free",
					account: "someone@example.com",
					primary: { usedPercent: 40, resetAt: now + 3_600_000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");

	const footer = t.rec.statuses.at(-1)?.value ?? "";
	assert.match(footer, /someone/, `the footer must name the account in use; got: ${footer}`);
	assert.match(
		footer,
		/\+\d+ ready|\d+ ready|no spare/i,
		`and say whether anywhere else can take over; got: ${footer}`,
	);
});

// ---------------------------------------------------------------------------
// OAuth refresh: losing a race must not be reported as a dead account
// ---------------------------------------------------------------------------

const { refreshWithDiskRetry, refreshAndPersistWithStorageLock } = (await import("../index.ts")) as {
	refreshWithDiskRetry: (opts: {
		credentials: any;
		refresh: (credentials: any) => Promise<any>;
		storedRefresh: () => string | undefined;
	}) => Promise<any>;
	refreshAndPersistWithStorageLock: (opts: {
		provider: string;
		credentials: any;
		authStorage: any;
		readLatest: () => any;
		refresh: (credentials: any) => Promise<any>;
		isShadowed?: (stored: any) => boolean;
		persistShadowed?: (credential: any) => void;
		signal?: AbortSignal;
	}) => Promise<any>;
};

test("an invalid_grant is retried with the token another process just wrote", async () => {
	// Anthropic rotates the refresh token on every use and invalidates the old one immediately.
	// Any second holder of that credential — another Pi window, a usage probe that raced the
	// request — therefore presents a token that was valid when it was read and is dead by the time
	// it is sent. That is a lost race, not a dead account, and the fresh token is already sitting
	// on disk. Retrying with it is the difference between a working account and one that gets
	// dropped and demands a re-login it does not need.
	const attempts: string[] = [];
	const result = await refreshWithDiskRetry({
		credentials: { type: "oauth", access: "old-access", refresh: "stale-refresh" },
		refresh: async (credentials: any) => {
			attempts.push(credentials.refresh);
			if (credentials.refresh === "stale-refresh")
				throw new Error(
					'HTTP request failed. status=400; body={"error": "invalid_grant", "error_description": "Refresh token not found or invalid"}',
				);
			return { access: "new-access", refresh: "newer-refresh", expires: 123 };
		},
		storedRefresh: () => "fresh-refresh-from-disk",
	});

	assert.deepEqual(
		attempts,
		["stale-refresh", "fresh-refresh-from-disk"],
		"the retry must use what is on disk now, not the credential it was handed",
	);
	assert.equal(result.access, "new-access", "and the refreshed token is what comes back");
});

test("Codex refresh_token_reused adopts the token another process just wrote", async () => {
	const attempts: string[] = [];
	const result = await refreshWithDiskRetry({
		credentials: { type: "oauth", access: "old-access", refresh: "stale-refresh" },
		refresh: async (credentials: any) => {
			attempts.push(credentials.refresh);
			if (credentials.refresh === "stale-refresh")
				throw new Error(
					'OpenAI Codex token refresh failed (401): {"error":{"code":"refresh_token_reused"}}',
				);
			return { access: "new-access", refresh: "newer-refresh", expires: 123 };
		},
		storedRefresh: () => "fresh-refresh-from-disk",
	});

	assert.deepEqual(attempts, ["stale-refresh", "fresh-refresh-from-disk"]);
	assert.equal(result.access, "new-access");
});

test("two storage instances serialize Codex refresh and make one network exchange", async () => {
	const { AuthStorage } = await import(new URL(
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js", import.meta.url).href);
	const root = mkdtempSync(join(tmpdir(), "codex-refresh-lock-"));
	const path = join(root, "auth.json");
	const provider = "openai-codex-account-3";
	const oldCredential = {
		type: "oauth",
		access: "old-access",
		refresh: "old-refresh",
		expires: 1,
		accountId: "account-3",
	};
	writeFileSync(path, JSON.stringify({ [provider]: oldCredential }));
	const firstStorage = AuthStorage.create(path);
	const secondStorage = AuthStorage.create(path);
	let exchanges = 0;
	let releaseFirst!: () => void;
	const firstEntered = new Promise<void>((resolve) => { releaseFirst = resolve; });
	let allowFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => { allowFirst = resolve; });
	const refresh = async () => {
		exchanges++;
		if (exchanges === 1) {
			releaseFirst();
			await firstGate;
		}
		return {
			type: "oauth",
			access: "new-access",
			refresh: "new-refresh",
			expires: Date.now() + 86_400_000,
			accountId: "account-3",
		};
	};
	const readLatest = () => JSON.parse(readFileSync(path, "utf8"))[provider];

	try {
		const first = refreshAndPersistWithStorageLock({
			provider,
			credentials: oldCredential,
			authStorage: firstStorage,
			readLatest,
			refresh,
		});
		await firstEntered;
		const second = refreshAndPersistWithStorageLock({
			provider,
			credentials: oldCredential,
			authStorage: secondStorage,
			readLatest,
			refresh,
		});
		allowFirst();
		const [a, b] = await Promise.all([first, second]);

		assert.equal(exchanges, 1, "the second process must adopt the first process's result");
		assert.equal(a.refresh, "new-refresh");
		assert.equal(b.refresh, "new-refresh");
		assert.equal(readLatest().refresh, "new-refresh");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("two OS processes serialize a shadowed Codex refresh through the production sidecar", async () => {
	const root = mkdtempSync(join(tmpdir(), "codex-refresh-processes-"));
	const authPath = join(root, "auth.json");
	const sidecarPath = join(root, "pi-multi-account-proxy-oauth.json");
	const callsPath = join(root, "refresh-calls.log");
	const provider = "openai-codex-account-3";
	const placeholder = childFacingAuthEntryForSlot(provider)!;
	const oldCredential = {
		type: "oauth", access: "old-access", refresh: "old-refresh", expires: 1,
	};
	writeFileSync(authPath, JSON.stringify({
		[provider]: placeholder,
		unrelated: { type: "api_key", key: "keep" },
	}));
	writeFileSync(sidecarPath, JSON.stringify({ [provider]: oldCredential }));
	const indexUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "../index.ts")).href;
	const authStorageUrl = pathToFileURL(join(
		dirname(fileURLToPath(import.meta.url)),
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js",
	)).href;
	const slotAuthUrl = pathToFileURL(join(
		dirname(fileURLToPath(import.meta.url)), "../slot-proxy-auth.ts",
	)).href;
	const script = `
		import { appendFileSync } from "node:fs";
		import { setTimeout as sleep } from "node:timers/promises";
		import { AuthStorage } from ${JSON.stringify(authStorageUrl)};
		import {
			readProxyOAuthSidecar,
			refreshAndPersistWithStorageLock,
			writeProxyOAuthSidecar,
		} from ${JSON.stringify(indexUrl)};
		import { isChildFacingPlaceholderForSlot } from ${JSON.stringify(slotAuthUrl)};
		const provider = ${JSON.stringify(provider)};
		const original = ${JSON.stringify(oldCredential)};
		const result = await refreshAndPersistWithStorageLock({
			provider,
			credentials: original,
			authStorage: AuthStorage.create(${JSON.stringify(authPath)}),
			readLatest: () => readProxyOAuthSidecar()[provider],
			refresh: async (current) => {
				appendFileSync(${JSON.stringify(callsPath)}, "exchange\\n");
				await sleep(150);
				return { ...current, access: "new-access", refresh: "new-refresh", expires: 4102444800000 };
			},
			isShadowed: (stored) => isChildFacingPlaceholderForSlot(stored, provider),
			persistShadowed: (credential) => writeProxyOAuthSidecar({
				...readProxyOAuthSidecar(), [provider]: credential,
			}),
		});
		if (result.refresh !== "new-refresh") process.exitCode = 2;
	`;
	const runChild = () =>
		new Promise<void>((resolve, reject) => {
			const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
				cwd: dirname(fileURLToPath(import.meta.url)),
				env: { ...process.env, PI_CODING_AGENT_DIR: root },
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stderr = "";
			child.stderr.on("data", (chunk) => { stderr += String(chunk); });
			child.on("error", reject);
			child.on("exit", (code) =>
				code === 0 ? resolve() : reject(new Error(`refresh child exited ${code}: ${stderr}`)),
			);
		});

	try {
		await Promise.all([runChild(), runChild()]);
		const calls = readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean);
		assert.equal(calls.length, 1, "only one process may exchange the one-use token");
		const auth = JSON.parse(readFileSync(authPath, "utf8"));
		const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
		assert.deepEqual(auth[provider], placeholder, "OAuth must remain hidden from children");
		assert.equal(auth.unrelated.key, "keep");
		assert.equal(sidecar[provider].refresh, "new-refresh");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a shadowed Codex slot updates the sidecar without exposing OAuth in auth.json", async () => {
	const { AuthStorage } = await import(new URL(
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js", import.meta.url).href);
	const root = mkdtempSync(join(tmpdir(), "codex-shadow-refresh-"));
	const authPath = join(root, "auth.json");
	const sidecarPath = join(root, "sidecar.json");
	const provider = "openai-codex-account-3";
	const placeholder = { type: "api_key", key: "placeholder" };
	const oldCredential = {
		type: "oauth", access: "old-access", refresh: "old-refresh", expires: 1,
	};
	writeFileSync(authPath, JSON.stringify({ [provider]: placeholder, unrelated: { type: "api_key", key: "keep" } }));
	writeFileSync(sidecarPath, JSON.stringify({ [provider]: oldCredential }));
	const storage = AuthStorage.create(authPath);

	try {
		const result = await refreshAndPersistWithStorageLock({
			provider,
			credentials: oldCredential,
			authStorage: storage,
			readLatest: () => JSON.parse(readFileSync(sidecarPath, "utf8"))[provider],
			refresh: async () => ({
				type: "oauth", access: "new-access", refresh: "new-refresh", expires: Date.now() + 86_400_000,
			}),
			isShadowed: (stored) => stored?.type === "api_key",
			persistShadowed: (credential) => {
				const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
				writeFileSync(sidecarPath, JSON.stringify({ ...sidecar, [provider]: credential }));
			},
		});

		const auth = JSON.parse(readFileSync(authPath, "utf8"));
		const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
		assert.deepEqual(auth[provider], placeholder);
		assert.equal(auth.unrelated.key, "keep");
		assert.equal(sidecar[provider].refresh, "new-refresh");
		assert.equal(result.refresh, "new-refresh");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a genuinely revoked token is not retried in a loop", async () => {
	// When disk holds the same token that just failed, nothing has changed and there is nothing to
	// retry — the account really is revoked and must fail fast so the rotation moves on.
	let calls = 0;
	await assert.rejects(
		refreshWithDiskRetry({
			credentials: { type: "oauth", access: "a", refresh: "same-refresh" },
			refresh: async () => {
				calls++;
				throw new Error('status=400; body={"error": "invalid_grant"}');
			},
			storedRefresh: () => "same-refresh",
		}),
		/invalid_grant/,
	);
	assert.equal(calls, 1, "one attempt, because a second would send the identical token");
});

test("a network failure is not mistaken for a revoked token", async () => {
	// Only invalid_grant means "this token is dead". A timeout must surface as itself, or a blip
	// would drop a perfectly good account out of the rotation.
	let calls = 0;
	await assert.rejects(
		refreshWithDiskRetry({
			credentials: { type: "oauth", access: "a", refresh: "r" },
			refresh: async () => {
				calls++;
				throw new Error("fetch failed: ETIMEDOUT");
			},
			storedRefresh: () => "different-token-on-disk",
		}),
		/ETIMEDOUT/,
	);
	assert.equal(calls, 1, "a transient error is not a reason to burn the disk token");
});

test("a revoked Claude login explains what revoked it, not just 'run /login'", async () => {
	// Re-logging in and being kicked out again hours later, repeatedly, with the tool saying only
	// "authorization is invalid, run /login", gives a person no way to break the cycle. Claude
	// Pro/Max logins from every CLI share ONE client id, and Anthropic keeps one live refresh
	// token per account for it — so signing the same account into a second tool, a second machine,
	// or a second slot here silently kills the first. That is the fact that ends the loop.
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		'OAuth refresh failed: status=400; body={"error": "invalid_grant", "error_description": "Refresh token not found or invalid"}',
	);

	const said = t.rec.notifies.join("\n");
	assert.match(said, /anthropic/, "it must name the slot");
	assert.match(
		said,
		/same account|another (tool|app|client)|signed in|elsewhere/i,
		`and name the cause, so re-logging in is not the only idea on offer; said: ${said}`,
	);
});

test("'best' switches straight to an account that can work right now", async () => {
	// `next` walks the ring one step at a time and `switch` needs a name typed exactly, so with
	// fourteen accounts — most of them spent — reaching a working one meant pressing next until
	// something answered. There was no way to say "just put me somewhere that works".
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
			"kimi-coding": { type: "api_key", key: "kimi-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {
				anthropic: now + 6 * 60 * 60 * 1000,
				"openai-codex-account-2": now + 6 * 60 * 60 * 1000,
			},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					plan: "free",
					serviceable: false,
					primary: { usedPercent: 100, resetAt: now + 27 * 86_400_000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	// Pin the starting point so the assertion can only be satisfied by `best` itself.
	t.setCurrent("anthropic", "claude-opus-4-8");
	t.rec.setModels.length = 0;
	await t.command("best");

	assert.equal(
		t.rec.setModels.length,
		1,
		`one decisive switch, not a walk through the ring; switches: ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.ok(
		t.rec.setModels[0].startsWith("kimi-coding/"),
		`it must land on the one account that can serve work; switches: ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.equal(t.ctx.model.provider, "kimi-coding");
});

test("'best' says so plainly when nothing can work", async () => {
	// Silence here would read as "it ignored me". If every account is spent, that is the answer.
	const now = Date.now();
	const t = setup({
		accounts: { anthropic: { type: "oauth", access: "a", refresh: "r" } },
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: { anthropic: now + 6 * 60 * 60 * 1000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	t.rec.notifies.length = 0;
	await t.command("best");

	const said = t.rec.notifies.join("\n");
	assert.match(
		said,
		/pi-multi-account:.*(no account|nothing|none)/i,
		`it must answer rather than do nothing silently; said: ${said}`,
	);
	assert.doesNotMatch(
		said,
		/unknown command|usage:/i,
		`and the command must exist; said: ${said}`,
	);
});

test("an account we cannot cheaply re-probe is not re-tried every ten minutes", async () => {
	// The recheck ceiling exists because a quota forecast is a guess and asking again is nearly
	// free — for accounts with a usage endpoint, where "asking" is a background probe that costs
	// the user nothing. Kimi publishes no such endpoint (every path 404s), so the only way to ask
	// is to spend a real turn: the user sends a message, it lands on the spent account, refuses,
	// and gets bounced. Doing that every ten minutes to an account that just said its quota
	// returns "in the next billing cycle" is exactly the thrashing this ceiling was meant to stop.
	const t = setup({
		accounts: {
			"kimi-coding": { type: "api_key", key: "kimi-key" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "kimi-coding", id: "k3" },
		config: { maxRecheckIntervalMs: 600_000, cooldownMs: 21_600_000 },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"kimi-coding",
		"k3",
		'403 {"error":{"message":"You\'ve reached your usage limit for this billing cycle. Your quota will be refreshed in the next cycle.","type":"access_terminated_error"}}',
	);

	const until = t.readState().exhaustedUntilByProvider?.["kimi-coding"] ?? 0;
	const minutes = Math.round((until - Date.now()) / 60_000);
	assert.ok(
		minutes > 30,
		`an account that can only be re-probed by spending a user turn must rest longer than the ceiling; got ${minutes}m`,
	);
});

test("an account with a usage endpoint still honours the recheck ceiling", async () => {
	// The ceiling must stay exactly as it was wherever asking is genuinely cheap — that is the
	// behaviour that stops a month-long forecast from parking a Codex account for weeks.
	const t = setup({
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "c-tok-3",
				refresh: "c-ref-3",
				accountId: "codex-3",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { maxRecheckIntervalMs: 600_000, cooldownMs: 21_600_000 },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"You have hit your ChatGPT usage limit. Try again in ~40000 min.",
	);

	const until = t.readState().exhaustedUntilByProvider?.["openai-codex-account-2"] ?? 0;
	const minutes = Math.round((until - Date.now()) / 60_000);
	assert.ok(
		minutes <= 11,
		`a cheaply re-probed account must still come back at the ceiling; got ${minutes}m`,
	);
});

test("accounts refresh fetches GLM CN API-key quota even with the footer disabled", async () => {
	const t = setup({ accounts: { "zai-coding-cn": { type: "api_key", key: "cn-fixture-key" } },
		current: { provider: "zai-coding-cn", id: "glm-test" }, config: { showUsage: false } });
	const originalFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (async (url: any, options: any) => {
		assert.equal(String(url), ZAI_CODING_CN_USAGE_URL);
		assert.equal(new Headers(options.headers).get("Authorization"), "cn-fixture-key");
		calls++;
		return Response.json({ data: { level: "pro", limits: [
			{ type: "CREDIT_LIMIT", unit: 3, number: 5, percentage: 25, nextResetTime: Date.now() + 3_600_000 },
		] } });
	}) as typeof fetch;
	try {
		await t.fire("session_start");
		await t.command("accounts refresh");
		assert.ok(calls > 0);
		assert.ok(t.rec.notifies.some((text) => text.includes("75%")), t.rec.notifies.join("\n"));
		assert.deepEqual(t.rec.setModels, []);
	} finally { await t.fire("session_shutdown"); globalThis.fetch = originalFetch; }
});

test("xAI cooldowns honour the cheap usage-probe recheck ceiling", async () => {
	const t = setup({
		accounts: {
			xai: {
				type: "oauth",
				access: xaiAccessToken("xai-user-123"),
				refresh: "xai-refresh",
			},
			anthropic: { type: "oauth", access: "a", refresh: "r" },
		},
		current: { provider: "xai", id: "grok-4.6" },
		config: { maxRecheckIntervalMs: 600_000, cooldownMs: 21_600_000 },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"xai",
		"grok-4.6",
		"You have reached your usage limit. Try again in ~40000 min.",
	);

	const until = t.readState().exhaustedUntilByProvider?.xai ?? 0;
	const minutes = Math.round((until - Date.now()) / 60_000);
	assert.ok(
		minutes <= 11,
		`xAI can be re-probed without spending a user turn; got ${minutes}m`,
	);
});

test("telemetry-backed xAI OAuth retains its existing bodyless 429 retry", async () => {
	const t = setup({
		current: { provider: "xai", id: "grok-4.6" },
		accounts: { ...TWO_ACCOUNTS, xai: { type: "oauth", access: xaiAccessToken("xai-user-123"), refresh: "xai-refresh" } },
		config: { childProxy: false },
	});
	try {
		await t.fire("after_provider_response", { status: 429, headers: { "retry-after": "120" } });
		await finishError(t, "xai", "grok-4.6", "429 status code (no body)");
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(t.readState().pendingFrom, "xai/grok-4.6");
		assert.equal(t.readState().exhaustedUntilByProvider?.xai, undefined);
		assert.match(t.rec.notifies.join("\n"), /same account and model in ~2m/i);
	} finally { await t.fire("session_shutdown"); }
});

test("an xAI API key limit does not persist a subscription cooldown based on the error body", async () => {
	const t = setup({
		accounts: {
			xai: { type: "api_key", key: "xai-test-key" },
			anthropic: { type: "oauth", access: "a", refresh: "r" },
		},
		current: { provider: "xai", id: "grok-4.6" },
		config: { maxRecheckIntervalMs: 600_000, cooldownMs: 21_600_000 },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"xai",
		"grok-4.6",
		"You have reached your usage limit. Try again in ~40000 min.",
	);

	assert.equal(t.readState().exhaustedUntilByProvider?.xai, undefined);
	await t.fire("session_shutdown");
});

test("switch accepts the name people actually type", async () => {
	// `switch kimi` answered `unknown provider "kimi"`, because the slot is called kimi-coding —
	// so the one command that reaches a chosen account directly required knowing the exact id,
	// and `next` was the only fallback. A short, unambiguous name is what a person types.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "r" },
			"kimi-coding": { type: "api_key", key: "kimi-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	t.rec.setModels.length = 0;
	await t.command("switch kimi");

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith("kimi-coding/")),
		`a short name must resolve; switches: ${JSON.stringify(t.rec.setModels)}, said: ${t.rec.notifies.join(" | ")}`,
	);
});

test("an ambiguous short name is refused with the options, not guessed", async () => {
	// Guessing between two Codex slots would silently spend the wrong account's quota.
	const t = setup({
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "c2",
				refresh: "r2",
				accountId: "codex-2",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "c3",
				refresh: "r3",
				accountId: "codex-3",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
	});
	await t.fire("session_start");
	t.rec.notifies.length = 0;
	await t.command("switch codex");

	const said = t.rec.notifies.join("\n");
	assert.match(said, /openai-codex-account-2/, `it must list the candidates; said: ${said}`);
	assert.match(said, /openai-codex-account-3/, `both of them; said: ${said}`);
});

test("an exact id still wins over any prefix match", async () => {
	// `ollama` must never resolve to `ollama-account-2` just because both start the same way.
	const t = setup({
		accounts: {
			ollama: { type: "api_key", key: "k1" },
			"ollama-account-2": { type: "api_key", key: "k2" },
			anthropic: { type: "oauth", access: "a", refresh: "r" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	t.rec.setModels.length = 0;
	await t.command("switch ollama");

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith("ollama/")),
		`the exact id must win; switches: ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("a confirmed-available account outranks one whose state is merely unknown", async () => {
	// `best` promised "an account that can work right now" and landed on Kimi, which was out of
	// quota. Ranking treated "the provider told us allowed:true" and "we have no idea" as the same
	// thing, so an unmeasurable account sitting earlier in the ring beat a measured, confirmed one.
	// Confirmation is evidence; absence of a cooldown is not.
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "r" },
			"kimi-coding": { type: "api_key", key: "kimi-key" },
			"openai-codex-account-7": {
				type: "oauth",
				access: "c7",
				refresh: "r7",
				accountId: "codex-7",
			},
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		// Kimi sits EARLIER in the ring than the codex slot, so only ranking can save this.
		config: { providerOrder: ["anthropic", "kimi-coding", "openai-codex"] },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-7": {
					provider: "openai-codex-account-7",
					family: "codex",
					fetchedAt: now,
					plan: "free",
					serviceable: true,
					primary: { usedPercent: 90, resetAt: now + 86_400_000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	t.setCurrent("anthropic", "claude-opus-4-8");
	t.rec.setModels.length = 0;
	await t.command("best");

	assert.ok(
		t.rec.setModels.some((m: string) => m.startsWith("openai-codex-account-7/")),
		`the confirmed account must win; switches: ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("when nothing is confirmed, best says the choice is a guess", async () => {
	// With every measurable account spent, the only candidates left are ones we cannot check.
	// Switching there silently reads as "it threw me somewhere random again" — which is exactly
	// how it looked. Saying it is an unverified guess makes the same action honest.
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "r" },
			"kimi-coding": { type: "api_key", key: "kimi-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: { anthropic: now + 3_600_000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	t.setCurrent("anthropic", "claude-opus-4-8");
	t.rec.notifies.length = 0;
	await t.command("best");

	const said = t.rec.notifies.join("\n");
	assert.match(
		said,
		/not confirmed|cannot be checked|unverified|no quota/i,
		`it must not present a guess as a verified choice; said: ${said}`,
	);
});

// ---------------------------------------------------------------------------
// Forced OAuth refresh: a rotated token must never be thrown away (issue #22)
// ---------------------------------------------------------------------------
//
// Anthropic (and Cursor) rotate the refresh token on every refresh call and revoke the old
// one immediately. So a forced refresh we cannot PERSIST does not merely fail — it destroys
// the account's credential and discards the replacement. On pi 0.84.x that is exactly what
// happened: `AuthStorage` no longer exposes the `set()` this extension persisted with, the
// post-refresh guard tripped every single time, and the user lost their Claude login roughly
// once a day, needing a manual `/login`.

test("a refreshed credential is persisted through pi 0.84's AuthStorage, which has no set()", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "stale", refresh: "live-refresh" },
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
		},
		config: { includeCursor: true },
		current: { provider: "cursor", id: "cursor-grok-4.6" },
		hostAuthStorage: "pi-0.84",
	});
	await t.fire("session_start");
	await finishError(
		t,
		"cursor",
		"cursor-grok-4.6",
		"Your authentication token has been invalidated. Please try signing in again.",
	);

	const childFacing = JSON.parse(readFileSync(AUTH, "utf8")).cursor;
	assert.equal(childFacing.type, "api_key");
	assert.equal(childFacing.key, "cursor-proxy");
	const sidecar = JSON.parse(
		readFileSync(join(AGENT_DIR, "pi-multi-account-proxy-oauth.json"), "utf8"),
	).cursor;
	assert.equal(
		sidecar.refresh,
		"rotated-refresh:live-refresh",
		"the rotated refresh token must reach the parent sidecar — the old one is already dead server-side",
	);
	assert.equal(sidecar.access, "rotated-access:live-refresh");
	assert.ok(
		!t.readState().invalidatedByProvider?.cursor,
		"a successful refresh is not a dead account",
	);
	assert.deepEqual(
		t.rec.setModels,
		[],
		"and a successful refresh stays on the same account",
	);
	uninstallCursorProvider();
});

test("with nowhere to persist, the token is never rotated in the first place", async () => {
	// The order matters more than the outcome: checking persistence AFTER the network call
	// is what burned the credential. A host that cannot store the result must never get as
	// far as asking the provider to rotate it.
	assert.equal(
		canPersistRefreshedCredentials({ read: async () => undefined }, () => false),
		false,
		"read-only storage plus an unwritable auth.json means no refresh may be attempted",
	);
	assert.equal(
		canPersistRefreshedCredentials({ modify: async () => {} }, () => false),
		true,
		"pi 0.84's modify() is a persistence path",
	);
	assert.equal(
		canPersistRefreshedCredentials({ set: () => {} }, () => false),
		true,
		"and so is the older set()",
	);
	assert.equal(
		canPersistRefreshedCredentials(undefined, () => true),
		true,
		"no AuthStorage at all still leaves our own writable auth.json",
	);
});

test("persistence falls through modify -> set -> auth.json instead of dropping the token", async () => {
	const credential = { type: "oauth", access: "new", refresh: "new-refresh" };

	const modified: any[] = [];
	assert.equal(
		await persistRefreshedCredentials(
			{
				modify: async (provider: string, fn: (current: any) => any) => {
					modified.push({ provider, next: await fn(undefined) });
				},
				set: () => assert.fail("modify succeeded; set must not be called"),
			},
			"anthropic",
			credential,
		),
		true,
	);
	assert.deepEqual(modified, [{ provider: "anthropic", next: credential }]);

	// A host whose modify() throws (locked file, read-only storage) must still land the token.
	const setCalls: any[] = [];
	assert.equal(
		await persistRefreshedCredentials(
			{
				modify: async () => {
					throw new Error("Read-only credential storage cannot modify auth.json");
				},
				set: (provider: string, value: any) => setCalls.push({ provider, value }),
			},
			"anthropic",
			credential,
		),
		true,
	);
	assert.deepEqual(setCalls, [{ provider: "anthropic", value: credential }]);

	// Neither method exists: write auth.json ourselves rather than lose a rotated token.
	let written: any;
	assert.equal(
		await persistRefreshedCredentials({ reload: () => {} }, "anthropic", credential, {
			read: () => ({ "openai-codex": { type: "oauth", access: "keep" } }),
			write: (data) => {
				written = data;
			},
		}),
		true,
	);
	assert.deepEqual(written, {
		"openai-codex": { type: "oauth", access: "keep" },
		anthropic: credential,
	});

	// And when nothing can store it, say so — never report a refresh that did not stick.
	assert.equal(
		await persistRefreshedCredentials({}, "anthropic", credential, {
			read: () => ({}),
			write: () => {
				throw new Error("EROFS");
			},
		}),
		false,
	);
});

test("a forced Cursor refresh loads the vendored provider, not the retired clone path", async () => {
	// Cursor's refresh used to be imported from
	// ~/.pi/agent/git/github.com/ndraiman/pi-cursor-provider/auth.ts — a path that stopped
	// existing when the provider was vendored into this extension (issue #20), so every
	// forced Cursor refresh threw before it could refresh anything.
	installCursorProvider();
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "stale", refresh: "cursor-refresh-token" },
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
		},
		config: { includeCursor: true },
		current: { provider: "cursor", id: "cursor-grok-4.6" },
		hostAuthStorage: "pi-0.84",
	});
	await t.fire("session_start");
	await finishError(
		t,
		"cursor",
		"cursor-grok-4.6",
		"Your authentication token has been invalidated. Please try signing in again.",
	);
	assert.deepEqual(
		cursorRefreshCalls(),
		["cursor-refresh-token"],
		"the refresh must actually reach the vendored provider's auth module",
	);
	uninstallCursorProvider();
});

// ---------------------------------------------------------------------------
// The registry is Pi's, not ours: narrowing /model must not delete models
// ---------------------------------------------------------------------------
//
// Pi's model registry is the single place ANYTHING — Pi itself, a `--models` pattern,
// another extension pinning a model by reference — asks "does this model exist?".
// Re-registering a provider with `models: []` answers "no" to every one of them, so
// emptying a provider Pi knows on its own does not hide a model, it deletes it. The
// caller then falls back to whatever the session is running on, which under rotation is
// a different account every few turns: invisible from here, undebuggable from there.

test("only-active never makes a model Pi knows on its own unresolvable", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c2",
				refresh: "cr2",
				accountId: "codex-2",
			},
			// A provider Pi knows from models.json / its own built-ins. This extension
			// never registered it and must never unregister it.
			zai: { type: "api_key", key: "sk-zai" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("only-active on");

	// Exactly how an outside caller resolves a pinned model.
	const resolvable = (provider: string) =>
		t.ctx.modelRegistry
			.getAll()
			.some((model: { provider: string }) => model.provider === provider);

	assert.ok(
		resolvable("zai"),
		"a pinned zai/* model must still resolve while /model is narrowed",
	);
	assert.ok(
		resolvable("anthropic"),
		"and so must Pi's own anthropic provider, even though it is not the active one",
	);
	assert.ok(
		resolvable("openai-codex-account-2"),
		"account aliases also remain in the public Pi catalog",
	);
});

test("only-active never empties a public provider, including account aliases", async () => {
	// A picker preference cannot remove routes from any independent Pi client.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c2",
				refresh: "cr2",
				accountId: "codex-2",
			},
			zai: { type: "api_key", key: "sk-zai" },
			openrouter: { type: "api_key", key: "sk-or" },
			ollama: { type: "api_key", key: "sk-ollama" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	// Login-only discovered providers legitimately start empty before authorization.
	const initiallyEmpty = new Set(t.rec.registrations.filter(r => r.models === 0).map(r => r.provider));
	await t.command("only-active on");
	const emptied = [
		...new Set(
			[...t.rec.registrations]
				.filter((r) => r.models === 0 && !initiallyEmpty.has(r.provider))
				.map((r) => r.provider),
		),
	];
	assert.deepEqual(
		emptied,
		[],
		`only-active emptied registered providers: ${emptied.join(", ")}`,
	);
});

test("a slot published into models.json is usable by a bare child, not just resolvable", async () => {
	// Publishing a provider Pi cannot authenticate is worse than not publishing it: the
	// model resolves and every call then dies at `credentials_not_configured`. Cursor's
	// real credential is an OAuth token this extension holds and a child cannot read, so
	// the published entry carries the proxy's own placeholder — the proxy recognises it
	// and supplies the real token itself.
	installCursorProvider();
	const t = setup({
		accounts: { cursor: { type: "oauth", access: "c", refresh: "cr" } },
		config: { includeCursor: true },
	});
	await t.fire("session_start");
	await wait(20);
	const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers?.cursor;
	assert.ok(slot, "the cursor slot must be provisioned into models.json");
	assert.equal(
		slot.apiKey,
		"cursor-proxy",
		"without a key Pi refuses the provider it can otherwise resolve",
	);
	assert.match(slot.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
	uninstallCursorProvider();
});

test("the published placeholder is the one the vendored proxy actually accepts", async () => {
	// The placeholder only works because cursor/cursor-shared.ts treats this exact string
	// as "no token on this request". If the vendored provider ever stops doing that,
	// publishing it would send a bogus bearer instead of falling back to the real token.
	const shared = readFileSync(
		join(dirname(fileURLToPath(import.meta.url)), "..", "cursor", "cursor-shared.ts"),
		"utf8",
	);
	assert.match(
		shared,
		/token === "cursor-proxy"/,
		"the vendored proxy must still recognise the placeholder we publish",
	);
});

// ---------------------------------------------------------------------------
// Mid-run context guard — wiring
//
// context-guard.test.ts proves the accounting and the elision. These prove the extension
// actually reaches them: the guard has to fire from inside the `context` hook (the only hook Pi
// runs before EVERY LLM call, including the hundreds inside one autonomous run) and it has to ask
// for a real summary only once the agent has settled.
// ---------------------------------------------------------------------------

/** A conversation shaped like the real 78-minute run: mostly large tool results. */
function bigConversation(turns: number) {
	const messages: any[] = [
		{ role: "user", content: [{ type: "text", text: "продовжуй" }], timestamp: 1 },
	];
	for (let i = 0; i < turns; i++) {
		messages.push({
			role: "assistant",
			provider: "openai-codex",
			model: "gpt-5.6-sol",
			stopReason: "toolUse",
			timestamp: 1000 + i,
			content: [{ type: "toolCall", id: `call-${i}`, name: "read", arguments: { path: `f${i}.ts` } }],
		});
		messages.push({
			role: "toolResult",
			toolCallId: `call-${i}`,
			toolName: "read",
			isError: false,
			timestamp: 2000 + i,
			content: [{ type: "text", text: "x".repeat(20_000) }], // 5 000 tokens each
		});
	}
	return messages;
}

for (const value of [undefined, null, false, 0, 1, "true", [], [true]]) {
	test(`context guard is opt-in: ${JSON.stringify(value)} neither trims nor compacts`, async () => {
		const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" }, config: { contextGuard: value } });
		t.ctx.model.contextWindow = 272_000;
		t.ctx.getSystemPrompt = () => "";
		const messages = bigConversation(50);
		const before = JSON.stringify(messages);
		const result = await t.fire("context", { messages });
		assert.equal(JSON.stringify(result?.messages ?? messages), before);
		t.setIdle(true);
		await t.fire("agent_settled", {});
		assert.equal(t.rec.compacts.length, 0);
	});
}

test("the context guard trims a mid-run request instead of letting it overflow", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "s".repeat(24_000);

	// ~250 000 tokens of tool results: past the soft line, and the point at which Pi itself would
	// still be doing nothing at all because the run has not ended.
	const messages = bigConversation(50);
	const result = await t.fire("context", { messages });

	assert.ok(result?.messages, "the guard must rewrite the outgoing request");
	assert.equal(result.messages.length, messages.length, "no message may be dropped");
	const stubbed = result.messages.filter(
		(m: any) =>
			m.role === "toolResult" && String(m.content?.[0]?.text ?? "").includes("context-guard"),
	);
	assert.ok(stubbed.length > 0, "old tool output must be left out of the request");
	// The tail the agent is actively working in stays verbatim.
	const last = result.messages[result.messages.length - 1];
	assert.equal(String(last.content[0].text).includes("context-guard"), false);
	// And the transcript Pi holds is untouched — we only shape what goes over the wire.
	assert.equal(messages[2].content[0].text.length, 20_000);
});

test("context guard preserves the serialized prefix until the outgoing request crosses the soft line again", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "s".repeat(24_000);
	const initial = bigConversation(50);
	const first = await t.fire("context", { messages: initial });
	assert.ok(first?.messages);
	for (let turns = 51; turns <= 54; turns++) {
		const result = await t.fire("context", { messages: bigConversation(turns) });
		assert.equal(JSON.stringify(result.messages.slice(0, initial.length)), JSON.stringify(first.messages),
			"small tool turns must not progressively rewrite the cached conversation prefix");
	}
	const grown = await t.fire("context", { messages: bigConversation(65) });
	assert.notEqual(JSON.stringify(grown.messages.slice(0, initial.length)), JSON.stringify(first.messages),
		"a genuinely full outgoing request still receives another bounded batch");
});

test("the context guard asks for a real summary only once the agent has settled", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	// Mid-run: nothing may call compact(), because the real one starts with an abort() and would
	// throw away the work the agent is in the middle of.
	t.setIdle(false);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 0, "compaction must never be triggered mid-run");

	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1, "a settled boundary is where the summary belongs");

	// A compaction rebuilds the message list, so every elision key now points at history that is
	// no longer in the request. If the guard kept them, the next small request would come back
	// stubbed for no reason — and the prompt cache would be thrown away with it.
	await t.fire("session_compact", {});
	// 20 turns: comfortably under the soft line, but long enough that part of it sits outside the
	// protected tail — so a stale elision key would visibly stub it.
	const afterCompaction = await t.fire("context", { messages: bigConversation(20) });
	assert.equal(afterCompaction, undefined, "stale elisions must not survive a summary");
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1, "and it must not immediately ask again");
});

test("a context-guard compaction continues only after its completion callback", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		compactSilent: true,
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1);
	assert.equal(
		t.rec.sent.length,
		0,
		"a guard compaction must not start a new turn while the summary is still in flight",
	);

	const onComplete = t.rec.compacts[0].onComplete as
		| ((result: unknown) => void)
		| undefined;
	onComplete?.({ summary: "test summary" });
	assert.equal(t.rec.sent.length, 1, "the completion callback must wake the unfinished task");
	assert.equal(t.rec.sent[0].options?.deliverAs, "followUp");
	assert.match(t.rec.sent[0].prompt, /compacted automatically/i);
});

test("a late guard compaction keeps its continuation while the host is still compacting", async (context) => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		compactSilent: true,
		config: { compactionWatchdogMs: 30 },
	});
	try {
		t.ctx.model.contextWindow = 272_000;
		t.ctx.getSystemPrompt = () => "";
		await t.fire("context", { messages: bigConversation(50) });
		context.mock.timers.enable({ apis: ["setTimeout"] });
		await t.fire("agent_settled", {});
		assert.equal(t.rec.compacts.length, 1);
		// Real Pi is not idle during compact(), unlike the old callback-less fixture.
		t.setIdle(false);
		context.mock.timers.tick(60);
		await Promise.resolve();
		assert.equal(t.rec.sent.length, 0, "the watchdog cannot overlap an active summary");
		await t.fire("agent_settled", {});
		assert.equal(t.rec.compacts.length, 1);
		// The host emits session_compact while busy, then clears its compacting state
		// before calling the initiating onComplete callback.
		await t.fire("session_compact", { reason: "manual", willRetry: false });
		t.setIdle(true);
		const complete = t.rec.compacts[0].onComplete as (result: unknown) => void;
		complete({ summary: "late summary" });
		assert.equal(t.rec.sent.length, 1, "late success must still resume the original task");
		complete({ summary: "duplicate callback" });
		assert.equal(t.rec.sent.length, 1, "the same completion cannot dispatch twice");
		assert.deepEqual(t.rec.setModels, [], "recovery must retain the selected route");
	} finally {
		await t.fire("session_shutdown");
	}
});

test("an obsolete guard callback cannot settle a newer compaction request", async (context) => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		compactSilent: true,
		config: { compactionWatchdogMs: 30 },
	});
	try {
		t.ctx.model.contextWindow = 272_000;
		t.ctx.getSystemPrompt = () => "";
		context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		await t.fire("context", { messages: bigConversation(50) });
		await t.fire("agent_settled", {});
		const oldComplete = t.rec.compacts[0].onComplete as (result: unknown) => void;
		// Here the host really IS idle with a dropped callback, so bounded recovery
		// remains legitimate. A subsequent request must own a different callback.
		context.mock.timers.tick(60);
		await Promise.resolve();
		assert.equal(t.rec.sent.length, 1);
		context.mock.timers.tick(120_001);
		await t.fire("context", { messages: bigConversation(50) });
		await t.fire("agent_settled", {});
		assert.equal(t.rec.compacts.length, 2);
		oldComplete({ summary: "obsolete result" });
		assert.equal(t.rec.sent.length, 1, "the old request cannot dispatch the newer request's wake");
		(t.rec.compacts[1].onComplete as (result: unknown) => void)({ summary: "current result" });
		assert.equal(t.rec.sent.length, 2, "the current request retains its own continuation");
	} finally {
		await t.fire("session_shutdown");
	}
});

for (const replacement of ["owner input", "shutdown", "user abort"] as const) {
	test(`a guard callback cannot resume work after ${replacement}`, async () => {
		const t = setup({
			current: { provider: "openai-codex", id: "gpt-5.6-sol" },
			compactSilent: true,
		});
		try {
			t.ctx.model.contextWindow = 272_000;
			t.ctx.getSystemPrompt = () => "";
			await t.fire("context", { messages: bigConversation(50) });
			await t.fire("agent_settled", {});
			assert.equal(t.rec.compacts.length, 1);
			if (replacement === "owner input") {
				await t.fire("input", { source: "interactive", text: "a different task" });
			} else if (replacement === "shutdown") {
				await t.fire("session_shutdown");
			} else {
				await t.fire("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] });
			}
			(t.rec.compacts[0].onComplete as (result: unknown) => void)({ summary: "obsolete summary" });
			assert.equal(t.rec.sent.length, 0, "obsolete callbacks are not new owner intent");
		} finally {
			await t.fire("session_shutdown");
		}
	});
}

test("continueAfterCompaction also opts out of context-guard wake", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		compactSilent: true,
		config: { continueAfterCompaction: false },
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	const onComplete = t.rec.compacts[0].onComplete as
		| ((result: unknown) => void)
		| undefined;
	onComplete?.({ summary: "test summary" });
	assert.equal(t.rec.sent.length, 0, "explicit opt-out must not start a new turn");
});

test("the context guard stands down when the model's window is unknown", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	// mkModel deliberately has no contextWindow: with no window there is no basis for a decision.
	const messages = bigConversation(50);
	const result = await t.fire("context", { messages });
	assert.equal(result, undefined, "no window ⇒ no opinion, never a guess");
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 0);
});

test("the context guard leaves an ordinary conversation completely alone", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "s".repeat(24_000);
	const result = await t.fire("context", { messages: bigConversation(2) });
	assert.equal(result, undefined);
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 0);
});

// The guard lives entirely in this extension, so a Pi update cannot delete it — but it CAN stop
// calling it. Every handler here is crash-isolated, so a removed hook does not fail loudly: the
// guard just never runs again. These lock the detection of that silent death.

test("the context guard reports itself when the host stops calling the pre-request hook", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110 };
	// Six LLM responses and not one `context` event: the hook the guard hangs off is gone.
	for (let i = 0; i < 6; i++) {
		await t.fire("message_end", {
			message: {
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-5.6-sol",
				stopReason: "stop",
				timestamp: 5000 + i,
				content: [{ type: "text", text: "ok" }],
				usage,
			},
		});
	}
	const warning = t.rec.notifies.find((n: string) => n.includes("context guard is NOT running"));
	assert.ok(warning, `expected a warning, got: ${JSON.stringify(t.rec.notifies)}`);
	// Said once, not on every turn.
	assert.equal(
		t.rec.notifies.filter((n: string) => n.includes("context guard is NOT running")).length,
		1,
	);
});

test("the context guard says so when it has no window to measure against", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	// mkModel has no contextWindow — the guard stands down, and silently standing down is exactly
	// the state a user must be told about rather than left to discover from an overflow.
	const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110 };
	for (let i = 0; i < 6; i++) {
		await t.fire("context", { messages: bigConversation(1) });
		await t.fire("message_end", {
			message: {
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-5.6-sol",
				stopReason: "stop",
				timestamp: 6000 + i,
				content: [{ type: "text", text: "ok" }],
				usage,
			},
		});
	}
	assert.ok(
		t.rec.notifies.some((n: string) => n.includes("standing down")),
		`expected a stand-down warning, got: ${JSON.stringify(t.rec.notifies)}`,
	);
	assert.equal(
		t.rec.notifies.some((n: string) => n.includes("context guard is NOT running")),
		false,
		"the hook is alive here — only the window is missing",
	);
});

test("a healthy guarded session says nothing at all", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";
	const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110 };
	for (let i = 0; i < 6; i++) {
		await t.fire("context", { messages: bigConversation(1) });
		await t.fire("message_end", {
			message: {
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-5.6-sol",
				stopReason: "stop",
				timestamp: 7000 + i,
				content: [{ type: "text", text: "ok" }],
				usage,
			},
		});
	}
	assert.equal(
		t.rec.notifies.some((n: string) => n.includes("context guard")),
		false,
		`a working guard must be silent; got: ${JSON.stringify(t.rec.notifies)}`,
	);
});

// ---------------------------------------------------------------------------
// Carrying the task on after an automatic compaction
//
// Pi ends the run whenever a threshold compaction fires. The continuation route is Pi's own:
// `_runAutoCompaction` returns `this.agent.hasQueuedMessages()`, and `_runAgentPrompt` turns a
// `true` there into `agent.continue()`, which drains the follow-up queue. Pi uses that for
// overflow recovery but queues nothing on the threshold path. These lock the one queued
// follow-up, and every case where it must stay silent.
// ---------------------------------------------------------------------------

/** Fire session_compact the way Pi does mid-run: the run loop is still live. */
async function fireCompact(t: ReturnType<typeof setup>, over: Record<string, unknown> = {}) {
	t.setIdle(false);
	return t.fire("session_compact", {
		compactionEntry: { type: "compaction", summary: "s", firstKeptEntryId: "e1" },
		fromExtension: false,
		reason: "threshold",
		willRetry: false,
		...over,
	});
}

const continuations = (t: ReturnType<typeof setup>) =>
	t.rec.customMessages.filter(
		(m) => m.message?.customType === "multi-account:continue-after-compaction",
	);

test("an automatic compaction carries the task on when explicitly enabled", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { continueAfterCompaction: true },
	});
	await t.fire("agent_start");
	await fireCompact(t);

	const queued = continuations(t);
	assert.equal(queued.length, 1, "exactly one follow-up may be queued");
	// followUp is what agent.continue() drains when the last message is an assistant — which is
	// always the case right after a compaction rebuilt the context.
	assert.equal(queued[0].options?.deliverAs, "followUp");
	assert.equal(queued[0].message.display, true, "the user must be able to see why it carried on");
	const text = String(queued[0].message.content);
	assert.match(text, /compacted/i);
	// The escape hatch that makes this safe: ~a third of compactions land on finished work, and
	// no cheap signal separates them, so the model is told plainly that "done" is a valid answer.
	assert.match(text, /really is finished/i);
	assert.match(text, /[Dd]o not restart/);
});

test("a tool turn already owns the next response on hosts without pendingResponse", async () => {
	const current = { provider: "openai-codex", id: "gpt-5.6-sol" };
	const t = setup({ current, config: { continueAfterCompaction: true } });
	try {
		await t.fire("agent_start");
		const message = { role: "assistant", provider: current.provider, model: current.id, stopReason: "toolUse" };
		await t.fire("message_end", { message });
		await t.fire("message_end", { message: { role: "toolResult", toolName: "read" } });
		await fireCompact(t);
		assert.equal(continuations(t).length, 0, "do not repeat a continuing tool loop");
		await t.fire("message_end", { message: { ...message, stopReason: "stop" } });
		await fireCompact(t);
		assert.equal(continuations(t).length, 1, "a later post-turn compaction still has a continuation");
	} finally { await t.fire("session_shutdown"); }
});

test("an automatic compaction continuation stays inside the current recovery chain", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { maxAutoContinuesPerPrompt: 1, continueAfterCompaction: true },
	});
	await t.fire("agent_start");
	await fireCompact(t);
	assert.equal(continuations(t).length, 1);

	// Pi starts the queued custom follow-up without an input event. before_agent_start must
	// recognise it as the continuation we just queued, not as a fresh owner prompt that resets
	// the shared failover/compaction budget.
	await t.fire("before_agent_start", {});
	await fireCompact(t);
	assert.equal(
		continuations(t).length,
		1,
		"the first continuation spent the one-hop budget; compaction must not reset it",
	);
});

test("it stays out of the way when Pi is already continuing the turn itself", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	await t.fire("agent_start");
	// Overflow recovery: Pi returns true from _runAutoCompaction on its own and calls continue().
	await fireCompact(t, { reason: "overflow", willRetry: true });
	assert.equal(continuations(t).length, 0, "a second queued message would double the turn");
});

test("a manual /compact is a deliberate pause and is never resumed", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	await t.fire("agent_start");
	await fireCompact(t, { reason: "manual" });
	assert.equal(continuations(t).length, 0);
});

test("nothing is queued once the session is idle", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	await t.fire("agent_start");
	t.setIdle(true);
	// With no live run the follow-up queue is never drained; the same call would instead append a
	// stray message that nothing delivers.
	await t.fire("session_compact", {
		compactionEntry: { type: "compaction", summary: "s", firstKeptEntryId: "e1" },
		reason: "threshold",
		willRetry: false,
	});
	assert.equal(continuations(t).length, 0);
});

test("pressing Esc stops the work; a compaction must not undo that", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	await t.fire("agent_start");
	const aborted = {
		role: "assistant",
		provider: "openai-codex",
		model: "gpt-5.6-sol",
		stopReason: "aborted",
		timestamp: messageTimestamp++,
		content: [{ type: "text", text: "half a thought" }],
	};
	t.setIdle(true);
	await t.fire("agent_end", { messages: [aborted] });
	await fireCompact(t);
	assert.equal(continuations(t).length, 0, "the user cancelled — carrying on would override them");
});

test("the auto-continue budget is shared with failover, not doubled", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { maxAutoContinuesPerPrompt: 2, continueAfterCompaction: true },
	});
	await t.fire("agent_start");
	await fireCompact(t);
	await fireCompact(t);
	assert.equal(continuations(t).length, 2, "within budget");
	await fireCompact(t);
	assert.equal(continuations(t).length, 2, "a task must not be able to keep itself alive forever");
});

test("contextGuard and continueAfterCompaction can each be turned off alone", async () => {
	const defaultOn = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
	});
	await defaultOn.fire("agent_start");
	await fireCompact(defaultOn);
	assert.equal(
		continuations(defaultOn).length,
		1,
		"post-compaction continuation is enabled by default for run-to-completion",
	);

	const off = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { continueAfterCompaction: false },
	});
	await off.fire("agent_start");
	await fireCompact(off);
	assert.equal(continuations(off).length, 0);

	const on = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { continueAfterCompaction: true },
	});
	await on.fire("agent_start");
	await fireCompact(on);
	assert.equal(continuations(on).length, 1, "explicit opt-in is on");
});

// ---------------------------------------------------------------------------
// The failover ladder — where work goes once the whole provider is spent
//
// Rotation's first step already works: 588 of 602 automatic failovers in the black box stayed
// inside the same provider family. The other 14 had no policy behind them and scattered across
// five destinations, and not one of the 602 ever reached a per-token account. These lock the
// ladder that replaces that, and — just as importantly — the two things it must never override.
// ---------------------------------------------------------------------------

/** Three live families plus a per-token provider, none of them cooling. */
const LADDER_ACCOUNTS = {
	anthropic: { type: "oauth" as const, access: "a", refresh: "ar" },
	"kimi-coding-account-2": { type: "oauth" as const, access: "k", refresh: "kr", accountId: "k2" },
	cursor: { type: "oauth" as const, access: "c", refresh: "cr", accountId: "cur" },
	openrouter: { type: "api_key" as const, key: "or-key" },
};

test("the ladder decides the hop the telemetry cannot", async () => {
	// Leaving Codex with nothing to separate the survivors: all live, none refused. This is the
	// exact spot where the old order fell through to discovery sequence and the destination was
	// effectively arbitrary.
	const t = setup({
		accounts: { ...LADDER_ACCOUNTS, "openai-codex": { type: "oauth", access: "o", refresh: "or2" } },
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { providerPriority: ["cursor", "kimi-coding", "anthropic"] },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(
		t.rec.setModels[0]?.startsWith("cursor/"),
		`the ladder's first rung must win; got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("reordering the ladder reorders the hop", async () => {
	// The same starting position, one setting different — nothing else may explain the change.
	const t = setup({
		accounts: { ...LADDER_ACCOUNTS, "openai-codex": { type: "oauth", access: "o", refresh: "or2" } },
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { providerPriority: ["anthropic", "cursor", "kimi-coding"] },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(
		t.rec.setModels[0]?.startsWith("anthropic/"),
		`got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("a per-token account is not spent while a flat-rate one is free", async () => {
	// Never reached automatically in 602 failovers, which was right — but by accident of
	// `providerOrder` being unable to name it, not by a policy anyone chose. Now it is the policy.
	const t = setup({
		accounts: { ...LADDER_ACCOUNTS, "openai-codex": { type: "oauth", access: "o", refresh: "or2" } },
		current: { provider: "openai-codex", id: "gpt-5.5" },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(t.rec.setModels.length > 0, "something must have been chosen");
	assert.equal(
		t.rec.setModels[0]?.startsWith("openrouter/"),
		false,
		`a subscription account was free; got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("naming a per-token provider first is honoured — it is the user's money", async () => {
	const t = setup({
		accounts: { ...LADDER_ACCOUNTS, "openai-codex": { type: "oauth", access: "o", refresh: "or2" } },
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { providerPriority: ["openrouter", "anthropic"] },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(
		t.rec.setModels[0]?.startsWith("openrouter/"),
		`got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("the ladder never pulls work off the current family while a sibling is free", async () => {
	// The step that already worked, and the one the ladder must not touch: staying on the family
	// keeps the model the user chose. A ladder that ranks anthropic first must still try the other
	// Codex slot before leaving Codex at all.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex": { type: "oauth", access: "o", refresh: "or2", accountId: "c1" },
			"openai-codex-account-2": { type: "oauth", access: "o2", refresh: "or3", accountId: "c2" },
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { providerPriority: ["anthropic", "openai-codex"] },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(
		t.rec.setModels[0]?.startsWith("openai-codex-account-2/"),
		`same-family failover outranks the ladder; got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("the ladder never sends work to an account the provider says is spent", async () => {
	// Evidence about one account beats a preference about its category. An earlier draft put the
	// ladder above the liveness signals and this is the case that caught it.
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-3": { type: "oauth", access: "c3", refresh: "r3", accountId: "codex-3" },
			alibaba: { type: "api_key", key: "qwen-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		// Codex is ranked ahead of Qwen — and is also reported 100 % used.
		config: { providerPriority: ["openai-codex", "qwen"] },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-3": {
					provider: "openai-codex-account-3",
					family: "codex",
					fetchedAt: now - 60 * 60 * 1000,
					primary: { usedPercent: 100, resetAt: now + 14 * 24 * 60 * 60 * 1000 },
				},
			},
			lastSwitches: [],
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("alibaba/")),
		`the live account must win over a higher-ranked spent one; got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("an empty ladder leaves every ordering exactly as it was", async () => {
	const t = setup({
		accounts: { ...LADDER_ACCOUNTS, "openai-codex": { type: "oauth", access: "o", refresh: "or2" } },
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { providerPriority: [] },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(t.rec.setModels.length > 0, "failover must still happen with no stated preference");
});

// ---- the command -----------------------------------------------------------

test("/multi-account priority reports the ladder without changing it", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-5" } });
	await t.command("priority");
	const said = t.rec.notifies.join("\n");
	assert.match(said, /failover priority/i);
	assert.match(said, /1\. anthropic/);
	assert.match(said, /everything else/);
	assert.equal(
		JSON.parse(readFileSync(CONFIG, "utf8")).providerPriority,
		undefined,
		"reporting must not write",
	);
});

test("/multi-account priority sets, persists and confirms a new ladder", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-5" } });
	await t.command("priority cursor claude kimi");
	const said = t.rec.notifies.join("\n");
	assert.match(said, /1\. cursor/);
	assert.match(said, /2\. anthropic/, "nicknames are resolved before being stored");
	assert.match(said, /3\. kimi-coding/);
	const raw = JSON.parse(readFileSync(CONFIG, "utf8"));
	assert.deepEqual(raw.providerPriority, ["cursor", "anthropic", "kimi-coding"]);
});

test("/multi-account priority names providers you are not logged in to", async () => {
	// Otherwise a typo produces a ladder that looks accepted and silently never applies.
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-5" } });
	await t.command("priority anthropic totally-made-up");
	assert.match(t.rec.notifies.join("\n"), /Not logged in.*totally-made-up/s);
});

test("/multi-account priority rejects an unreadable list instead of wiping the ladder", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-5" } });
	await t.command("priority ///");
	assert.match(t.rec.notifies.join("\n"), /could not read any provider name/i);
	assert.equal(
		JSON.parse(readFileSync(CONFIG, "utf8")).providerPriority,
		undefined,
		"a rejected list must leave the stored ladder untouched",
	);
});

test("/multi-account priority distinguishes reset from clear", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-5" } });
	await t.command("priority none");
	assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).providerPriority, []);
	assert.match(t.rec.notifies.join("\n"), /cleared/i);

	await t.command("priority reset");
	const raw = JSON.parse(readFileSync(CONFIG, "utf8"));
	assert.deepEqual(raw.providerPriority, [
		"anthropic",
		"openai-codex",
		"openai",
		"kimi-coding",
		"cursor",
		"qwen",
		"ollama",
	]);
});

// ---------------------------------------------------------------------------
// Pi's published files: the contract this extension actually depends on
//
// Two Pi changes have broken this extension without announcing themselves, because neither
// auth.json nor models.json carries a schema version. These lock the detection: the extension
// looks at the files, and says so when one stops matching.
// ---------------------------------------------------------------------------

const contractWarning = (t: ReturnType<typeof setup>) =>
	t.rec.notifies.find((message) => message.includes("no longer matches what this extension"));

test("a healthy install says nothing about the file contract", async () => {
	rmSync(MODELS, { force: true });
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	await t.fire("session_start");
	assert.equal(contractWarning(t), undefined, `notifies=${t.rec.notifies.join(" | ")}`);
	await t.fire("session_shutdown");
});

test("a models.json written with bare model ids is reported at session start", async () => {
	// The real incident: bare strings where Pi requires objects made Pi reject the WHOLE file, so
	// every custom provider the user had vanished at once, silently.
	writeFileSync(
		MODELS,
		JSON.stringify({
			// A third-party provider on purpose: our own slots get rewritten by provisioning, and
			// the point of the check is the file as the USER left it.
			providers: { "my-local-thing": { api: "openai-completions", models: ["k3"] } },
		}),
	);
	try {
		const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
		await t.fire("session_start");
		const warning = contractWarning(t);
		assert.ok(warning, `expected a contract warning; notifies=${t.rec.notifies.join(" | ")}`);
		assert.match(warning, /models\.json/);
		assert.match(warning, /bare string/);
		// Blast radius, or it reads like a problem confined to one slot.
		assert.match(warning, /ENTIRE file/);
		await t.fire("session_shutdown");
	} finally {
		rmSync(MODELS, { force: true });
	}
});

test("a corrupt published file is reported rather than silently ignored", async () => {
	writeFileSync(MODELS, "{ this is not json");
	try {
		const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
		await t.fire("session_start");
		const warning = contractWarning(t);
		assert.ok(warning, `notifies=${t.rec.notifies.join(" | ")}`);
		assert.match(warning, /will not parse/);
		await t.fire("session_shutdown");
	} finally {
		rmSync(MODELS, { force: true });
	}
});

test("settings.json is NOT judged before a switch has happened", async () => {
	// At session start the file legitimately still names the previous session's choice. Warning
	// about that would be noise on every single startup.
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		settings: { defaultProvider: "openai-codex-account-2", defaultModel: "gpt-5.5" },
	});
	await t.fire("session_start");
	assert.equal(contractWarning(t), undefined, `notifies=${t.rec.notifies.join(" | ")}`);
	await t.fire("session_shutdown");
});

test("after a switch, settings drift is diagnosed only on Pi versions that auto-persist it", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		settings: { defaultProvider: "anthropic", defaultModel: "claude-opus-4-8" },
		config: { debugLog: true },
	});
	await t.fire("session_start");
	assert.equal(contractWarning(t), undefined, "nothing to judge yet");

	t.setCurrent("openai-codex-account-2", "gpt-5.5");
	await t.fire("model_select", { model: { provider: "openai-codex-account-2", id: "gpt-5.5" } });
	await t.fire("agent_start");

	const warning = contractWarning(t);
	if (piAutoPersistsSelectedModel(PI_HOST_VERSION)) {
		assert.ok(warning, `expected a legacy stale-default warning; notifies=${t.rec.notifies.join(" | ")}`);
		assert.match(warning, /anthropic\/claude-opus-4-8/);
		assert.match(warning, /openai-codex-account-2\/gpt-5\.5/);
		assert.match(warning, /child/);
	} else {
		assert.equal(
			warning,
			undefined,
			`Pi ${PI_HOST_VERSION} intentionally keeps model selection session-scoped`,
		);
	}

	const logged = readDebugLog().filter((entry) => entry.kind === "pi_contract_checked");
	assert.ok(logged.length > 0, "the black box must record the session-start check");
	assert.equal(
		logged.at(-1)?.unpromised?.includes("settings-default-model-autowritten"),
		false,
		"documented versioned persistence must not remain on the unpromised list",
	);
	await t.fire("session_shutdown");
});

test("after a switch, settings.json naming the live model is silent", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		settings: { defaultProvider: "anthropic", defaultModel: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	// Pi did its job: the file follows the switch.
	t.setCurrent("openai-codex-account-2", "gpt-5.5");
	writeFileSync(
		SETTINGS,
		JSON.stringify({ defaultProvider: "openai-codex-account-2", defaultModel: "gpt-5.5" }),
	);
	await t.fire("model_select", { model: { provider: "openai-codex-account-2", id: "gpt-5.5" } });
	await t.fire("agent_start");
	assert.equal(contractWarning(t), undefined, `notifies=${t.rec.notifies.join(" | ")}`);
	await t.fire("session_shutdown");
});

// ---------------------------------------------------------------------------
// What the rotation looks like to something that does NOT load this extension
// ---------------------------------------------------------------------------

test("with the proxy off, status says which slots an extension-free child cannot authenticate to", async () => {
	// Measured 2026-08-24: a numbered slot with an OAuth credential resolves by name and then
	// fails with "No API key found", because Pi honours OAuth only for a provider definition that
	// declares the flow. Publishing the name is not publishing a usable route.
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { childProxy: false },
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2" },
			zai: { type: "api_key", key: "sk-zai" },
		},
	});
	await t.fire("session_start");
	t.rec.notifies.length = 0;
	await t.command("status");
	const status = t.rec.notifies.at(-1) ?? "";
	assert.match(status, /Extension-free children: \d+\/\d+ rotation slots usable/);
	// The numbered OAuth slot is the unusable one; the built-in and the API-key account are not.
	assert.match(status, /cannot authenticate: [^\n]*openai-codex-account-2/);
	assert.equal(/cannot authenticate: [^\n]*\bzai\b/.test(status), false, status);
	await t.fire("session_shutdown");
});

test("with the proxy off, status warns that the saved default a bare unpinned child inherits is unusable", async () => {
	// A child without --model inherits settings.json. Since Pi 0.84.3 this saved global choice is
	// deliberately independent of the current session's live route; if it is unusable, the child
	// silently falls back to another provider. Explicitly pinned broker/subagent children bypass it.
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		settings: { defaultProvider: "openai-codex-account-2", defaultModel: "gpt-5.5" },
		config: { childProxy: false },
	});
	await t.fire("session_start");
	t.rec.notifies.length = 0;
	await t.command("status");
	const status = t.rec.notifies.at(-1) ?? "";
	assert.match(status, /openai-codex-account-2/);
	assert.match(status, /first-available provider/);
	await t.fire("session_shutdown");
});

test("a canonical port held by an independent process cannot hang session_start", async () => {
	// A same-process listener can re-enter listen() synchronously after EADDRINUSE on some Node
	// versions, which let the ownership test below pass while every second real Pi process hung.
	// Hold the canonical port from another process to reproduce the actual multi-session boundary.
	process.env.PI_MULTI_ACCOUNT_SLOT_PROXY_PORT = String(nextSlotProxyPort++);
	const port = currentSlotProxyPort();
	const blocker = spawn(
		process.execPath,
		[
			"-e",
			`require("node:net").createServer().listen(${port}, "127.0.0.1", () => process.stdout.write("ready\\n"))`,
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	await new Promise<void>((resolve, reject) => {
		blocker.once("error", reject);
		blocker.stdout.once("data", () => resolve());
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const t = setup({
			reuseSlotProxyPort: true,
			current: { provider: "anthropic", id: "claude-opus-4-8" },
		});
		await Promise.race([
			t.fire("session_start"),
			new Promise((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("session_start remained pending after EADDRINUSE")),
					2_000,
				);
			}),
		]);
		await t.fire("session_shutdown");
	} finally {
		if (timer) clearTimeout(timer);
		blocker.kill();
	}
});

test("a second process that cannot own the canonical port leaves the owner's files alone", async () => {
	// The listening port IS the ownership token for the SHARED files. A second Pi process — and
	// a `pi-subagents` child is just another process on this machine — used to hit EADDRINUSE,
	// quietly take a RANDOM port, and republish every rotation slot against itself. The owner's
	// children were then pointed at a socket that died the moment that short-lived process
	// exited, and its shutdown restored auth.json and unpublished routes that were never its
	// own. A non-owner may serve its own callers, but must not touch models.json or auth.json.
	const owner = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2" },
		},
	});
	await owner.fire("session_start");
	const ownerRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers[
		"openai-codex-account-2"
	]?.baseUrl;
	assert.match(
		String(ownerRoute),
		new RegExp(`^http://127\\.0\\.0\\.1:${currentSlotProxyPort()}/`),
		"precondition: the owner published its own loopback route",
	);
	assert.equal(
		JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"]?.type,
		"api_key",
		"precondition: the owner shadowed the credential a child must not see",
	);

	// A second instance on the same machine, contending for the port the owner still holds. It
	// starts from the files exactly as the owner left them — that is what a real second process
	// finds on disk, shadow and all.
	const second = setup({
		reuseSlotProxyPort: true,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: JSON.parse(readFileSync(AUTH, "utf8")),
	});
	await second.fire("session_start");
	assert.equal(
		JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl,
		ownerRoute,
		"a non-owner must not repoint the owner's published route at itself",
	);

	await second.fire("session_shutdown");
	const after = JSON.parse(readFileSync(MODELS, "utf8"));
	assert.equal(
		after.providers?.["openai-codex-account-2"]?.baseUrl,
		ownerRoute,
		"a non-owner must not unpublish the owner's route on its own shutdown",
	);
	assert.equal(
		JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"]?.type,
		"api_key",
		"a non-owner must not restore credentials the owner is still shadowing",
	);
	await owner.fire("session_shutdown");
});

test("a slot published against a parent-owned loopback route counts as usable", async () => {
	// This is what the Cursor slots already do: a non-secret placeholder plus a route the parent
	// serves, so the child authenticates to this machine and the real token never leaves.
	writeFileSync(
		MODELS,
		JSON.stringify({
			providers: {
				"openai-codex-account-2": {
					api: "openai-codex-responses",
					baseUrl: "http://127.0.0.1:41999/v1",
					apiKey: "codex-proxy",
					models: [{ id: "gpt-5.5" }],
				},
			},
		}),
	);
	try {
		const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
		await t.fire("session_start");
		t.rec.notifies.length = 0;
		await t.command("status");
		const status = t.rec.notifies.at(-1) ?? "";
		assert.equal(
			/cannot authenticate: [^\n]*openai-codex-account-2/.test(status),
			false,
			status,
		);
		await t.fire("session_shutdown");
	} finally {
		rmSync(MODELS, { force: true });
	}
});

test("user modelOverrides survive proxy publication, rediscovery, and shutdown cleanup", async () => {
	rmSync(MODELS, { force: true });
	const modelOverrides = {
		"claude-opus-5": { contextWindow: 466_384, maxTokens: 64_000 },
	};
	writeFileSync(
		MODELS,
		JSON.stringify({
			providers: {
				anthropic: {
					api: "anthropic-messages",
					baseUrl: "https://stale.example.invalid",
					models: [{ id: "claude-opus-5", contextWindow: 1_000_000 }],
					modelOverrides,
				},
			},
		}),
	);
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-5" },
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
		},
	});
	try {
		await t.fire("session_start");
		let provider = JSON.parse(readFileSync(MODELS, "utf8")).providers.anthropic;
		assert.match(provider.baseUrl, /^http:\/\/127\.0\.0\.1:/);
		assert.deepEqual(provider.modelOverrides, modelOverrides);

		// Force rediscovery to replace stale generated routing/catalog data again. The user's
		// override layer must survive even when provisioning cannot take its no-op fast path.
		provider.baseUrl = "https://stale-again.example.invalid";
		provider.models = [{ id: "claude-opus-5", contextWindow: 1_000_000 }];
		writeFileSync(MODELS, JSON.stringify({ providers: { anthropic: provider } }));
		await t.command("rediscover");
		await new Promise<void>((resolve) => setImmediate(resolve));
		provider = JSON.parse(readFileSync(MODELS, "utf8")).providers.anthropic;
		assert.match(provider.baseUrl, /^http:\/\/127\.0\.0\.1:/);
		assert.deepEqual(provider.modelOverrides, modelOverrides);
	} finally {
		await t.fire("session_shutdown");
	}
	assert.deepEqual(
		JSON.parse(readFileSync(MODELS, "utf8")).providers.anthropic,
		{ modelOverrides },
		"shutdown must remove the dead loopback route without deleting user model metadata",
	);
	rmSync(MODELS, { force: true });
});

test("with the proxy on, the OAuth slots a child could not use become usable", async () => {
	// The whole point of the parent-owned route: the slot the rotation chose is the slot the
	// child runs on, instead of Pi's first-available provider on some other vendor.
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		settings: { defaultProvider: "openai-codex-account-2", defaultModel: "gpt-5.5" },
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2" },
		},
	});
	try {
		await t.fire("session_start");
		t.rec.notifies.length = 0;
		await t.command("status");
		const status = t.rec.notifies.at(-1) ?? "";
		assert.equal(
			/cannot authenticate: [^\n]*openai-codex-account-2/.test(status),
			false,
			status,
		);
		assert.equal(/first-available provider/.test(status), false, status);

		// And the route it was published against is this machine, with a non-secret placeholder —
		// the real OAuth token must never be written into a file a child reads.
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"];
		assert.ok(slot, "the slot must be published for a bare child to resolve it");
		assert.equal(new URL(slot.baseUrl).hostname, "127.0.0.1");
		// A key must be published or Pi refuses the provider outright; which shape it takes per
		// family is covered by its own test.
		assert.ok(typeof slot.apiKey === "string" && slot.apiKey.length > 0);
		const published = readFileSync(MODELS, "utf8");
		assert.equal(published.includes("c-tok-2"), false, "no real token in a published file");
		assert.equal(published.includes("c-ref-2"), false);
	} finally {
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

/** Talk to the running proxy the way a bare child would: plain HTTP on loopback. */
function callProxy(
	baseUrl: string,
	path: string,
	headers: Record<string, string>,
	body = "{}",
): Promise<{ status: number; body: string }> {
	const url = new URL(baseUrl + path);
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: url.hostname,
				port: url.port,
				path: url.pathname + url.search,
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
			},
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					text += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}

test("the proxy swaps the placeholder for the real token and never forwards the placeholder", async () => {
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "acct-9",
			},
		},
	});
	const realFetch = globalThis.fetch;
	const seen: Array<{ url: string; headers: Record<string, string> }> = [];
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"];
		assert.ok(slot?.baseUrl, "the slot must be published against the running proxy");

		globalThis.fetch = (async (input: any, init: any) => {
			seen.push({ url: String(input), headers: { ...(init?.headers ?? {}) } });
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		const response = await callProxy(slot.baseUrl, "/codex/responses", {
			authorization: `Bearer ${slot.apiKey}`,
			// Pi fills this in from the placeholder it was given; the proxy must replace it.
			"chatgpt-account-id": "pi-multi-account-proxy",
		});
		assert.equal(response.status, 200);
		assert.equal(seen.length, 1, "the request must reach the upstream exactly once");
		assert.equal(seen[0].url, "https://chatgpt.com/backend-api/codex/responses");
		// The real credential is added here and only here — a child never holds it.
		assert.equal(seen[0].headers.authorization, "Bearer c-tok-2");
		assert.equal(seen[0].headers["chatgpt-account-id"], "acct-9");
		assert.equal(
			JSON.stringify(seen[0].headers).includes(slot.apiKey),
			false,
			"the placeholder must never travel upstream",
		);
	} finally {
		globalThis.fetch = realFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("the proxy refreshes an expired opaque Anthropic token before forwarding", async () => {
	// Anthropic OAuth access tokens (`sk-ant-oat…`) are not JWTs, so there is no `exp` to decode.
	// The stored `expires` is the only expiry signal; ignoring it forwards a dead token upstream.
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			"anthropic-account-2": {
				type: "oauth",
				access: "sk-ant-oat01-opaque-expired",
				refresh: "a-ref-2",
				expires: Date.now() - 60_000,
			},
		},
	});
	const realFetch = globalThis.fetch;
	let refreshes = 0;
	let forwardedAuth: string | undefined;
	t.ctx.modelRegistry.authStorage.forceRefreshProvider = async (provider: string) => {
		if (provider === "anthropic-account-2") {
			refreshes++;
			const stored = JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"));
			stored[provider] = { ...stored[provider], access: "sk-ant-oat01-refreshed", expires: Date.now() + 3600_000 };
			writeFileSync(PROXY_OAUTH_SIDECAR, JSON.stringify(stored));
		}
		return { status: "refreshed" };
	};
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"];
		assert.ok(slot?.baseUrl, "the slot must be published against the running proxy");
		globalThis.fetch = (async (_url: any, options: any) => {
			forwardedAuth = new Headers(options.headers).get("authorization") ?? undefined;
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		const response = await callProxy(slot.baseUrl, "/v1/messages", {
			authorization: `Bearer ${slot.apiKey}`,
		});
		assert.equal(response.status, 200);
		assert.equal(refreshes, 1, "an opaque token past its stored expiry must be refreshed first");
		assert.equal(forwardedAuth, "Bearer sk-ant-oat01-refreshed", "the newly persisted token must actually go upstream");
	} finally {
		globalThis.fetch = realFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("opaque Anthropic expiry accepts seconds and refreshes inside the flight slack only", async () => {
	for (const [expires, expected] of [
		[Math.floor((Date.now() - 60_000) / 1000), 1],
		[Math.floor((Date.now() + 30_000) / 1000), 1],
		[Date.now() + 30_000, 1],
		[Date.now() + 600_000, 0],
		[undefined, 0],
	] as const) {
		rmSync(MODELS, { force: true });
		const t = setup({ accounts: { "anthropic-account-2": {
			type: "oauth", access: "sk-ant-oat01-expiry-fixture", refresh: "fixture-refresh", expires,
		} } });
		const originalFetch = globalThis.fetch;
		let refreshes = 0;
		t.ctx.modelRegistry.authStorage.forceRefreshProvider = async (id: string) => {
			refreshes++;
			const hidden = readProxyOAuthSidecar();
			writeProxyOAuthSidecar({ ...hidden, [id]: { ...hidden[id], access: "fresh-fixture", expires: Date.now() + 3600_000 } });
			return { status: "refreshed" };
		};
		try {
			await t.fire("session_start");
			const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"];
			globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
			assert.equal((await callProxy(slot.baseUrl, "/v1/messages", { authorization: `Bearer ${slot.apiKey}` })).status, 200);
			assert.equal(refreshes, expected, `stored expiry ${expires}`);
		} finally {
			globalThis.fetch = originalFetch;
			await t.fire("session_shutdown");
			rmSync(MODELS, { force: true });
		}
	}
});

for (const [outcome, expectedStatus] of [
	["unsupported", "unsupported"], ["transient", "transient"], ["terminal", "terminal"], ["throw", "transient"],
	["unpersisted", "unusable"], ["replaced", "terminal"], ["removed", "unusable"],
] as const) {
	test(`issue 132: expired proxy credential is not forwarded on ${outcome}`, async () => {
		rmSync(MODELS, { force: true });
		rmSync(DEBUG_LOG, { force: true });
		const id = "anthropic-account-2";
		const old = { type: "oauth", access: "fixture-stale", refresh: "fixture-refresh", expires: Date.now() - 1000 };
		const t = setup({ accounts: { [id]: old }, config: { debugLog: true } });
		const realFetch = globalThis.fetch;
		const detail = "private-exchange-diagnostic";
		let upstream = 0, attempts = 0;
		t.ctx.modelRegistry.authStorage = outcome === "unsupported" ? { set: () => assert.fail("no unlocked fallback") } : {
			forceRefreshProvider: async () => {
				attempts++;
				if (outcome === "throw") throw new Error(detail);
				if (outcome === "removed") writeProxyOAuthSidecar({});
				if (outcome === "replaced") writeProxyOAuthSidecar({ [id]: { ...old, access: "new-login", expires: Date.now() + 3600_000 } });
				return { status: expectedStatus === "unusable" ? "refreshed" : expectedStatus, error: detail };
			},
		};
		// Use the real OAuth adapter against a rejected grant, not just a host stub.
		if (outcome === "terminal") delete t.ctx.modelRegistry.authStorage;
		try {
			await t.fire("session_start");
			const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers[id];
			globalThis.fetch = (async (url: any) => {
				if (outcome === "terminal" && new URL(String(url)).pathname.endsWith("/oauth/token")) {
					attempts++;
					return Response.json({ error: "invalid_grant", error_description: detail }, { status: 400 });
				}
				upstream++;
				return Response.json({});
			}) as typeof fetch;
			const request = () => callProxy(slot.baseUrl, "/v1/messages", { authorization: `Bearer ${slot.apiKey}` });
			const response = await request();
			assert.equal(upstream, 0, "never send stale OAuth, a placeholder or a different login");
			assert.equal(response.status, outcome === "terminal" ? 401 : 503);
			const failures = readDebugLog().filter(e => e.kind === "slot_proxy_refresh_failed" && e.slot === id);
			assert.deepEqual(failures.map(e => e.status), [expectedStatus]);
			if (outcome === "terminal") {
				assert.match(response.body, /\/login anthropic-account-2/);
				assert.ok(t.rec.notifies.some(message => message.includes(`/login ${id}`)));
				assert.equal((await request()).status, 401);
				assert.equal(attempts, 1, "a rejected grant is not retried before re-login");
			}
			const state = existsSync(STATE) ? readFileSync(STATE, "utf8") : "{}";
			assert.equal(!!JSON.parse(state).invalidatedByProvider?.[id], outcome === "terminal");
			await t.command("status");
			const path = outcome === "unsupported" ? "unsupported" : outcome === "terminal" ? "proxy-sidecar-only" : "host";
			assert.equal(readDebugLog().find(e => e.kind === "pi_contract_checked")?.forcedRefresh, path);
			assert.ok(t.rec.notifies.at(-1)?.includes(`Forced OAuth refresh: ${path}`));
			assert.equal([state, response.body, ...t.rec.notifies, readFileSync(DEBUG_LOG, "utf8")].join(" ").includes(detail), false);
		} finally { globalThis.fetch = realFetch; await t.fire("session_shutdown"); rmSync(MODELS, { force: true }); }
	});
}

function anthropicOAuthFixtureResponse(modelId: string, tool = true): string {
	return [
		{ type: "message_start", message: { id: "oauth-fixture", type: "message", role: "assistant", model: modelId, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: "call_oauth_fixture", name: "Read", input: {} } : { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: '{"path":"fixture.txt"}' } : { type: "text_delta", text: "DONE" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

test("numbered Anthropic parent and bare native streams preserve OAuth identity and tool roundtrips", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ accounts: { [slotId]: {
		type: "oauth", access: "sk-ant-oat01-private-fixture", refresh: "private-fixture-refresh", expires: Date.now() + 3600_000,
	} } });
	const originalFetch = globalThis.fetch;
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers[slotId];
		const native = (await import("@earendil-works/pi-ai/compat")).getApiProvider("anthropic-messages")!;
		assert.ok(slot.apiKey.includes("sk-ant-oat"));
		assert.equal(readFileSync(MODELS, "utf8").includes("private-fixture"), false);
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slotId].key, slot.apiKey);
		const model: any = { provider: slotId, api: "anthropic-messages", id: "claude-sonnet-4-6", baseUrl: slot.baseUrl,
			reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
		const tool = { name: "read", description: "fixture", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
		for (const streamSimple of [t.providerConfigs.get(slotId).streamSimple, native.streamSimple]) {
			const context: any = usesModernAgentContext(PI_HOST_VERSION)
				? { messages: [{ role: "system", content: "OAUTH_SYSTEM_FIXTURE", toolsAdded: [tool], timestamp: 0 }, { role: "user", content: "fixture request", timestamp: 1 }] }
				: { systemPrompt: "OAUTH_SYSTEM_FIXTURE", tools: [tool], messages: [{ role: "user", content: "fixture request", timestamp: 1 }] };
			const untouched = structuredClone(context);
			const upstream: any[] = [];
			globalThis.fetch = (async (url: any, init: any) => {
				assert.equal(new URL(String(url)).origin, "https://api.anthropic.com");
				assert.equal(new URL(String(url)).pathname, "/v1/messages");
				upstream.push({ headers: Object.fromEntries(new Headers(init.headers)), body: JSON.parse(Buffer.from(init.body).toString("utf8")) });
				return new Response(anthropicOAuthFixtureResponse(model.id, upstream.length === 1), { headers: { "content-type": "text/event-stream" } });
			}) as typeof fetch;
			const clientUrls: string[] = [], clientBodies: any[] = [];
			const options: any = { apiKey: slot.apiKey, maxRetries: 0, fetch: async (url: any, init: any) => {
				clientUrls.push(String(url));
				clientBodies.push(JSON.parse(init.body));
				const requested = new URL(String(url));
				const published = new URL(slot.baseUrl);
				assert.equal(requested.origin, published.origin);
				assert.equal(requested.pathname, published.pathname + "/v1/messages");
				const response = await callProxy(slot.baseUrl, "/v1/messages" + requested.search, Object.fromEntries(new Headers(init.headers)), init.body);
				return new Response(response.body, { status: response.status, headers: { "content-type": "text/event-stream" } });
			} };
			const stream = streamSimple(model, context, options);
			assert.equal(stream instanceof Promise, false, "public stream construction remains synchronous");
			const first = await stream.result();
			assert.equal(first.stopReason, "toolUse", `${first.errorMessage ?? ""}; client URLs: ${JSON.stringify(clientUrls)}`);
			const call: any = first.content.find((block: any) => block.type === "toolCall");
			assert.equal(call?.name, "read", "native OAuth response mapping must return the actual Pi tool name");
			assert.deepEqual(call.arguments, { path: "fixture.txt" });
			assert.deepEqual(context, untouched);
			context.messages.push(first, { role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "OAUTH_RESULT_FIXTURE" }], isError: false, timestamp: 2 });
			const second = streamSimple(model, context, options);
			const events: any[] = [];
			for await (const event of second) events.push(event);
			assert.equal((await second.result()).stopReason, "stop");
			assert.ok(events.some(event => event.type === "done"));
			assert.equal(upstream.length, 2);
			for (const request of upstream) {
				assert.equal(request.headers.authorization, "Bearer sk-ant-oat01-private-fixture");
				assert.equal(request.headers["x-api-key"], undefined);
				assert.equal(request.headers["x-app"], "cli");
				assert.deepEqual(request.body, clientBodies[upstream.indexOf(request)], 'the proxy must not generate billing metadata');
				assert.match(JSON.stringify(request.body), /OAUTH_SYSTEM_FIXTURE/);
				assert.equal(request.body.tools.find((item: any) => /read/i.test(item.name))?.name, "Read");
				assert.equal(JSON.stringify(request).includes(slot.apiKey), false);
			}
			assert.match(JSON.stringify(upstream[1].body), /OAUTH_RESULT_FIXTURE/);
		}
	} finally {
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

for (const expired of [true, false]) test(`expired numbered Codex cannot keep probing usage or the catalog with a rejected grant (local expiry=${expired})`, async () => {
	const id = "openai-codex-account-3";
	const t = setup({ accounts: { [id]: { type: "oauth", accountId: "fixture", access: "stale",
		refresh: "fixture-refresh", expires: Date.now() + (expired ? -1000 : 3600_000) } }, current: { provider: id, id: "gpt-5.5" },
		config: { autoDiscoverModels: true, showUsage: true, includeOllama: false, includeCursor: false } });
	delete t.ctx.modelRegistry.authStorage;
	const original = globalThis.fetch;
	const events: string[] = [];
	globalThis.fetch = (async (input) => {
		if (String(input).endsWith("/oauth/token")) {
			events.push("refresh");
			return Response.json({ error: "invalid_grant" }, { status: 400 });
		}
		events.push("metadata");
		return Response.json({}, { status: 401 });
	}) as typeof fetch;
	try {
		await t.fire("session_start");
		await t.command("accounts refresh");
		assert.deepEqual(events, expired ? ["refresh"] : ["metadata", "refresh"],
			"only the first refusal may exchange the rejected grant");
		assert.ok(t.readState().invalidatedByProvider?.[id]);
	} finally { globalThis.fetch = original; await t.fire("session_shutdown"); rmSync(MODELS, { force: true }); }
});

test("an expired proxy fallback cannot take over a prompt until it actually refreshes", async () => {
	const a = "openai-codex-account-2", b = "openai-codex-account-3", c = "openai-codex-account-4";
	const id = "gpt-5.5";
	const t = setup({ current: { provider: a, id }, accounts: {
		[a]: { type: "oauth", access: "a", refresh: "r", accountId: "one" },
		[b]: { type: "oauth", access: "b", refresh: "s", accountId: "two", expires: Date.now() - 1000 },
		[c]: { type: "oauth", access: "c", refresh: "t", accountId: "three" },
	}, config: { autoDiscover: false, fallbacks: [a, b, c] } });
	t.ctx.modelRegistry.authStorage.forceRefreshProvider = async () => ({ status: "transient", error: "unavailable" });
	try {
		await t.fire("session_start");
		await finishError(t, a, id, "429 usage_limit_reached");
		assert.deepEqual(t.rec.setModels, [c + "/" + id]);
		assert.equal(t.readState().invalidatedByProvider?.[b], undefined);
	} finally { await t.fire("session_shutdown"); rmSync(MODELS, { force: true }); }
});

test("expired numbered Codex refreshes once under the proxy lock before forwarding, with no private host API", async () => {
	const id = "openai-codex-account-3";
	const t = setup({ accounts: { [id]: { type: "oauth", accountId: "fixture", access: "stale",
		refresh: "fixture-refresh", expires: Date.now() - 1000 } } });
	delete t.ctx.modelRegistry.authStorage;
	const original = globalThis.fetch;
	const fresh = codexAccessToken("fixture", "fixture-user", "2");
	const events: string[] = [];
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers[id];
		const before = readFileSync(AUTH, "utf8");
		globalThis.fetch = (async (input, init) => {
			if (String(input).endsWith("/oauth/token")) {
				events.push(existsSync(AUTH + ".lock") && String(init?.body).includes("fixture-refresh") ? "refresh" : "unsafe");
				return Response.json({ access_token: fresh, refresh_token: "fixture-rotated", expires_in: 3600 });
			}
			events.push(new Headers(init?.headers).get("authorization") === "Bearer " + fresh &&
				readProxyOAuthSidecar()[id]?.access === fresh ? "fresh" : "stale");
			return Response.json({ ok: true });
		}) as typeof fetch;
		const request = () => callProxy(slot.baseUrl, "/codex/responses", { authorization: "Bearer " + slot.apiKey });
		const replies = await Promise.all([request(), request()]);
		assert.deepEqual(events, ["refresh", "fresh", "fresh"]);
		assert.deepEqual(replies.map(r => r.status), [200, 200]);
		assert.equal(readFileSync(AUTH, "utf8"), before);
	} finally { globalThis.fetch = original; await t.fire("session_shutdown"); rmSync(MODELS, { force: true }); }
});

test("numbered API-key slots retain direct native publication while OAuth siblings use the proxy", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ accounts: { [slotId]: { type: "api_key", key: "sk-ant-api-numbered-fixture" },
		"openai-codex-account-2": { type: "oauth", access: "codex-oauth-fixture", refresh: "codex-refresh" } } });
	try {
		await t.fire("session_start");
		const providers = JSON.parse(readFileSync(MODELS, "utf8")).providers;
		assert.equal(providers[slotId].baseUrl, "https://api.anthropic.com");
		assert.equal(providers[slotId].apiKey, undefined);
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slotId].key, "sk-ant-api-numbered-fixture");
		assert.equal(JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"))[slotId], undefined);
		assert.equal(new URL(providers["openai-codex-account-2"].baseUrl).hostname, "127.0.0.1");
		assert.equal(t.providerConfigs.get(slotId).baseUrl, "https://api.anthropic.com");
	} finally { await t.fire("session_shutdown"); rmSync(MODELS, { force: true }); }
});

test("an API-key slot's stale loopback accepts only its current key and preserves API-key shaping", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ accounts: { [slotId]: { type: "api_key", key: "sk-ant-api-current-fixture" } } });
	const originalFetch = globalThis.fetch;
	let calls = 0;
	try {
		await t.fire("session_start");
		globalThis.fetch = (async (url: any, init: any) => {
			calls++;
			assert.equal(new URL(String(url)).origin, "https://api.anthropic.com");
			const headers = new Headers(init.headers);
			assert.equal(headers.get("x-api-key"), "sk-ant-api-current-fixture");
			assert.equal(headers.get("authorization"), null);
			assert.equal(headers.get("x-app"), null);
			assert.equal(Buffer.from(init.body).toString("utf8"), "{}");
			return Response.json({ ok: true });
		}) as typeof fetch;
		const route = publishedRouteFor(currentSlotProxyPort(), slotId);
		assert.equal((await callProxy(route, "/v1/messages", { "x-api-key": "wrong-api-fixture" })).status, 401);
		assert.equal(calls, 0);
		assert.equal((await callProxy(route, "/v1/messages", { "x-api-key": "sk-ant-api-current-fixture" })).status, 200);
		assert.equal(calls, 1);
	} finally { globalThis.fetch = originalFetch; await t.fire("session_shutdown"); rmSync(MODELS, { force: true }); }
});

test("legacy set-only refresh persistence updates the private sidecar without writing public OAuth", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ accounts: { [slotId]: { type: "oauth", access: "old-private-fixture", refresh: "old-refresh" } } });
	try {
		await t.fire("session_start");
		const before = JSON.parse(readFileSync(AUTH, "utf8"))[slotId];
		const next = { type: "oauth", access: "new-private-fixture", refresh: "new-refresh", expires: Date.now() + 3600_000 };
		assert.equal(await persistRefreshedCredentials({ set: () => assert.fail("must not expose OAuth through public AuthStorage") }, slotId, next), true);
		assert.deepEqual(JSON.parse(readFileSync(AUTH, "utf8"))[slotId], before);
		assert.deepEqual(JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"))[slotId], next);
	} finally { await t.fire("session_shutdown"); rmSync(MODELS, { force: true }); }
});

test("production Anthropic refresh keeps a shadowed slot private throughout persistence", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ hostAuthStorage: "pi-0.84", accounts: { [slotId]: { type: "oauth", access: "sk-ant-oat01-expired-production-fixture", refresh: "production-refresh-fixture", expires: Date.now() - 1000 } } });
	const originalFetch = globalThis.fetch;
	const snapshots: any[] = [];
	let refreshes = 0, forwarded: string | undefined;
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers[slotId];
		const modify = t.ctx.modelRegistry.authStorage.modify;
		t.ctx.modelRegistry.authStorage.modify = async (...args: any[]) => {
			const result = await modify(...args);
			snapshots.push(JSON.parse(readFileSync(AUTH, "utf8"))[slotId]);
			await wait(10); // A bare child could observe this committed auth snapshot.
			return result;
		};
		globalThis.fetch = (async (url: any, init: any) => {
			if (new URL(String(url)).pathname.endsWith("/oauth/token")) {
				refreshes++;
				return Response.json({ access_token: "sk-ant-oat01-rotated-production-fixture", refresh_token: "rotated-production-refresh", expires_in: 3600 });
			}
			assert.equal(new URL(String(url)).origin, "https://api.anthropic.com");
			forwarded = new Headers(init.headers).get("authorization") ?? undefined;
			return Response.json({ ok: true });
		}) as typeof fetch;
		const result = await callProxy(slot.baseUrl, "/v1/messages", { authorization: `Bearer ${slot.apiKey}` });
		assert.equal(result.status, 200, result.body);
		assert.equal(refreshes, 1);
		assert.equal(forwarded, "Bearer sk-ant-oat01-rotated-production-fixture");
		assert.ok(snapshots.length > 0, "the real production AuthStorage persistence path was exercised");
		assert.ok(snapshots.every(entry => entry.type === "api_key" && entry.key === slot.apiKey), JSON.stringify(snapshots));
		assert.equal(JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"))[slotId].access, "sk-ant-oat01-rotated-production-fixture");
	} finally { globalThis.fetch = originalFetch; await t.fire("session_shutdown"); rmSync(MODELS, { force: true }); }
});

test("the Anthropic wrapper preserves ordinary API-key request semantics and pre-dispatch cancellation", async () => {
	const t = setup({ accounts: { anthropic: { type: "api_key", key: "sk-ant-api-plain-fixture" } } });
	const streamSimple = t.providerConfigs.get("anthropic").streamSimple;
	const model: any = { provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet-4-6", baseUrl: "https://api.anthropic.com",
		reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	const tool = { name: "read", description: "fixture", parameters: { type: "object", properties: {} } };
	const context: any = usesModernAgentContext(PI_HOST_VERSION)
		? { messages: [{ role: "system", content: "PLAIN_API_SYSTEM", toolsAdded: [tool], timestamp: 0 }, { role: "user", content: "fixture", timestamp: 1 }] }
		: { systemPrompt: "PLAIN_API_SYSTEM", tools: [tool], messages: [{ role: "user", content: "fixture", timestamp: 1 }] };
	let captured: any;
	await streamSimple(model, context, { apiKey: "sk-ant-api-plain-fixture", maxRetries: 0, fetch: async (_url: any, init: any) => {
		captured = { headers: Object.fromEntries(new Headers(init.headers)), body: JSON.parse(init.body) };
		return new Response('{"error":{"message":"fixture stop"}}', { status: 400 });
	} }).result();
	assert.ok(captured);
	assert.equal(captured.headers["x-api-key"], "sk-ant-api-plain-fixture");
	assert.equal(captured.headers.authorization, undefined);
	assert.equal(captured.headers["x-app"], undefined);
	assert.equal(captured.body.tools[0].name, "read");
	assert.equal(JSON.stringify(captured.body).includes("x-anthropic-billing-header:"), false);
	const abort = new AbortController(); abort.abort();
	let fetches = 0;
	const stopped = await streamSimple(model, context, { apiKey: "sk-ant-oat01-cancel-fixture", signal: abort.signal, maxRetries: 0,
		fetch: async () => { fetches++; throw new Error("must not dispatch an already cancelled request"); } }).result();
	assert.equal(stopped.stopReason, "aborted", stopped.errorMessage);
	assert.equal(fetches, 0);
});

test("an extension-free Pi subprocess authenticates a numbered Anthropic slot and completes a native tool roundtrip", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ accounts: { [slotId]: { type: "oauth", access: "sk-ant-oat01-private-cli-fixture", refresh: "private-cli-refresh", expires: Date.now() + 3600_000 } } });
	const originalFetch = globalThis.fetch;
	let child: ReturnType<typeof spawn> | undefined;
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers[slotId];
		const modelId = slot.models.find((model: any) => /sonnet/.test(model.id))?.id ?? slot.models[0].id;
		writeFileSync(join(AGENT_DIR, "fixture.txt"), "OAUTH_CLI_RESULT");
		const requests: any[] = [];
		globalThis.fetch = (async (url: any, init: any) => {
			assert.equal(new URL(String(url)).origin, "https://api.anthropic.com");
			const body = JSON.parse(Buffer.from(init.body).toString("utf8"));
			requests.push({ body, headers: Object.fromEntries(new Headers(init.headers)) });
			return new Response(anthropicOAuthFixtureResponse(modelId, requests.length === 1), { headers: { "content-type": "text/event-stream" } });
		}) as typeof fetch;
		const cli = fileURLToPath(new URL("./cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
		child = spawn(process.execPath, [cli, "-p", "--mode", "json", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
			"--system-prompt", "OAUTH_CLI_SYSTEM", "--model", `${slotId}/${modelId}`, "--tools", "read", "Read fixture.txt then reply DONE"], {
			cwd: AGENT_DIR,
			env: { PATH: process.env.PATH, HOME: AGENT_DIR, PI_CODING_AGENT_DIR: AGENT_DIR, PI_OFFLINE: "1", PI_TELEMETRY: "0", TERM: "dumb", NO_COLOR: "1" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "", stderr = "";
		child.stdout!.on("data", chunk => { stdout += chunk; });
		child.stderr!.on("data", chunk => { stderr += chunk; });
		const exit = await new Promise<number | null>((resolve, reject) => {
			const timeout = setTimeout(() => { child?.kill("SIGTERM"); reject(new Error("bare Pi OAuth fixture timed out")); }, 30_000);
			child!.once("error", error => { clearTimeout(timeout); reject(error); });
			child!.once("close", code => { clearTimeout(timeout); resolve(code); });
		});
		assert.equal(exit, 0, stderr + stdout);
		assert.match(stdout, /DONE/);
		assert.equal(requests.length, 2, stderr + stdout);
		for (const request of requests) {
			assert.equal(request.headers.authorization, "Bearer sk-ant-oat01-private-cli-fixture");
			assert.equal(request.headers["x-app"], "cli");
			assert.match(JSON.stringify(request.body), /OAUTH_CLI_SYSTEM/);
			assert.equal(request.body.tools.find((tool: any) => /read/i.test(tool.name))?.name, "Read");
			assert.equal(JSON.stringify(request).includes(slot.apiKey), false);
		}
		assert.match(JSON.stringify(requests[1].body), /OAUTH_CLI_RESULT/);
	} finally {
		child?.kill("SIGTERM");
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("the slot proxy distinguishes a truncated HTTP 200 from a complete response without logging payloads", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ accounts: { [slotId]: { type: "oauth", access: "sk-ant-oat01-body-fixture", refresh: "body-refresh" } } });
	const originalFetch = globalThis.fetch;
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers[slotId];
		for (const truncate of [false, true]) {
			const start = readDebugLog().length;
			let source!: ReadableStreamDefaultController<Uint8Array>;
			globalThis.fetch = async () => new Response(new ReadableStream<Uint8Array>({
				start(controller) { source = controller; controller.enqueue(new TextEncoder().encode("private-payload-sentinel")); },
			}), { status: 200 });
			const response = await originalFetch(slot.baseUrl + "/v1/messages", {
				method: "POST", body: "{}", headers: { authorization: `Bearer ${slot.apiKey}` }, signal: AbortSignal.timeout(3_000),
			});
			assert.equal(response.status, 200);
			const reader = response.body!.getReader();
			assert.equal((await reader.read()).done, false);
			if (truncate) {
				source.error(new Error("private-upstream-sentinel", { cause: { code: "UND_ERR_SOCKET" } }));
				await assert.rejects(reader.read());
			} else {
				source.close();
				assert.equal((await reader.read()).done, true);
			}
			const events = readDebugLog().slice(start).filter(e => e.slot === slotId && e.kind.startsWith("slot_proxy_"));
			assert.deepEqual(events.map(e => [e.kind, e.status]), [[truncate ? "slot_proxy_body_failed" : "slot_proxy_forwarded", 200]]);
			assert.doesNotMatch(JSON.stringify(events), /private-.*-sentinel|sk-ant-oat01-body-fixture/);
			if (truncate) assert.equal(events[0].code, "UND_ERR_SOCKET");
		}
		const before = readDebugLog().length;
		globalThis.fetch = async () => { throw Object.assign(new Error("private-message-sentinel"), { code: "private-code-sentinel" }); };
		const failure = await originalFetch(slot.baseUrl + "/v1/messages", {
			method: "POST", body: "{}", headers: { authorization: `Bearer ${slot.apiKey}` }, signal: AbortSignal.timeout(3_000),
		});
		assert.equal(failure.status, 502);
		assert.doesNotMatch(await failure.text(), /private-.*-sentinel/);
		const events = readDebugLog().slice(before).filter(e => e.slot === slotId);
		assert.deepEqual(events.map(e => e.kind), ["slot_proxy_upstream_failed"]);
		assert.doesNotMatch(JSON.stringify(events), /private-.*-sentinel/);
	} finally {
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("a disconnected loopback caller aborts its upstream request without a provider failure verdict", async () => {
	rmSync(MODELS, { force: true });
	const t = setup({ accounts: { "anthropic-account-2": { type: "oauth", access: "sk-ant-oat01-cancel-fixture", refresh: "cancel-refresh" } } });
	const originalFetch = globalThis.fetch;
	let req: ReturnType<typeof httpRequest> | undefined;
	let began!: () => void, cancelled!: () => void;
	const started = new Promise<void>(resolve => { began = resolve; });
	const aborted = new Promise<void>(resolve => { cancelled = resolve; });
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"];
		globalThis.fetch = ((_: any, init: any) => new Promise<Response>((_resolve, reject) => {
			assert.ok(init.signal instanceof AbortSignal);
			init.signal.addEventListener("abort", () => { cancelled(); reject(new DOMException("caller cancelled", "AbortError")); }, { once: true });
			began();
		})) as typeof fetch;
		const before = readDebugLog().length;
		const url = new URL(slot.baseUrl + "/v1/messages");
		req = httpRequest(url, { method: "POST", headers: { authorization: `Bearer ${slot.apiKey}` } });
		req.on("error", () => {}); req.end("{}");
		await Promise.race([started, wait(2000).then(() => { throw new Error("proxy request did not start"); })]);
		req.destroy();
		await Promise.race([aborted, wait(2000).then(() => { throw new Error("upstream cancellation did not propagate"); })]);
		assert.deepEqual(readDebugLog().slice(before).filter(e => e.kind.startsWith("slot_proxy_")).map(e => e.kind), ["slot_proxy_caller_closed"]);
	} finally {
		req?.destroy();
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("the proxy refuses a caller that did not come from a slot we published", async () => {
	// A loopback port is reachable by every process on this machine, and what sits behind it is
	// the user's subscription. Anything that cannot present the published placeholder is refused
	// before a single upstream call is made.
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2" },
		},
	});
	const realFetch = globalThis.fetch;
	let upstreamCalls = 0;
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"];
		globalThis.fetch = (async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			// Other background fetches can overlap this fixture. Count only inference
			// dispatch, and never let any of these calls escape to the network.
			if (method === "POST" && (url.pathname.endsWith("/codex/responses") || url.pathname.endsWith("/v1/messages"))) {
				upstreamCalls++;
			}
			return new Response("{}", { status: 200 });
		}) as typeof fetch;

		const noKey = await callProxy(slot.baseUrl, "/codex/responses", {});
		assert.equal(noKey.status, 401);
		const wrongKey = await callProxy(slot.baseUrl, "/codex/responses", {
			authorization: "Bearer sk-someone-elses-key",
		});
		assert.equal(wrongKey.status, 401);
		// Nor may the refusal repeat back what was presented — refusals get logged.
		assert.equal(wrongKey.body.includes("sk-someone-elses-key"), false);

		const port = new URL(slot.baseUrl).port;
		const unknownSlot = await callProxy(`http://127.0.0.1:${port}/anthropic-account-9`, "/v1/messages", {
			authorization: `Bearer ${slot.apiKey}`,
		});
		assert.equal(unknownSlot.status, 404);

		assert.equal(upstreamCalls, 0, "no refused request may reach an upstream");
	} finally {
		// Keep the stub in place through shutdown, so nothing this session fires on its way out
		// can reach the network either.
		try {
			await t.fire("session_shutdown");
		} finally {
			globalThis.fetch = realFetch;
			rmSync(MODELS, { force: true });
		}
	}
});

test("the proxy refuses a WebSocket upgrade so Pi falls back to SSE without a wasted round trip", async () => {
	// Measured on a real bare child: Pi's Codex API tries a WebSocket first and only then POSTs
	// over SSE. Forwarding that attempt upstream would spend a request that could never work.
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2" },
		},
	});
	const realFetch = globalThis.fetch;
	let upstreamCalls = 0;
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"];
		globalThis.fetch = (async () => {
			upstreamCalls++;
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		const response = await callProxy(slot.baseUrl, "/codex/responses", {
			authorization: `Bearer ${slot.apiKey}`,
			upgrade: "websocket",
			// `connection: upgrade` would make Node treat this as a real handshake; the header
			// alone is enough to prove the request path refuses it.
		});
		assert.equal(response.status, 501);
		assert.equal(upstreamCalls, 0);
	} finally {
		globalThis.fetch = realFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("the Codex slot is published with a token-shaped placeholder that carries nothing real", async () => {
	// Pi's Codex API reads an account id out of the key before it will send anything at all
	// (measured: "Failed to extract accountId from token" on a plain placeholder). The shape is
	// therefore required — the content must still be worthless.
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "acct-real-9",
			},
		},
	});
	try {
		await t.fire("session_start");
		const published = readFileSync(MODELS, "utf8");
		const slot = JSON.parse(published).providers["openai-codex-account-2"];
		assert.equal(slot.api, "openai-codex-responses");
		const payload = JSON.parse(
			Buffer.from(String(slot.apiKey).split(".")[1], "base64").toString("utf8"),
		);
		// The user's real account id must not be in a file a child reads — the proxy substitutes it.
		assert.equal(payload["https://api.openai.com/auth"].chatgpt_account_id, "pi-multi-account-proxy");
		assert.equal(published.includes("acct-real-9"), false);
		assert.equal(published.includes("c-tok-2"), false);
	} finally {
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

// ---------------------------------------------------------------------------
// The rotation that never sent a request
//
// Recorded on a real machine: 275 account switches in four minutes, alternating between
// openai-codex-account-2 and openai-codex-account-3 roughly every 1.24 s, with not one request
// leaving the machine and a free Anthropic account sitting unasked at the top of the ladder.
// Esc did nothing because there was no run to cancel, and `/multi-account stop` had to be typed
// several times before it took.
//
// The mechanism: `findFallbackModels` admits a same-family sibling whose meter reads 100 % as
// long as it has "not refused this session", and the pending-resume path rotates onto an account
// without ever sending it a request — so it never refuses, so it stays admissible for ever. Two
// such siblings re-admit each other indefinitely, and same-model ranks them above the free
// account every time.
// ---------------------------------------------------------------------------

/** Four accounts: three spent Codex slots and one live Anthropic one. */
const SPENT_CODEX_FLEET: Account = {
	"openai-codex": { type: "oauth", access: "c1", refresh: "r1", accountId: "codex-1" },
	"openai-codex-account-2": { type: "oauth", access: "c2", refresh: "r2", accountId: "codex-2" },
	"openai-codex-account-3": { type: "oauth", access: "c3", refresh: "r3", accountId: "codex-3" },
	anthropic: { type: "oauth", access: "a1", refresh: "ar1" },
};

/** A meter that reads "spent" without any refusal having happened yet. */
function spentCodexUsage(provider: string, now: number) {
	return {
		provider,
		family: "codex",
		fetchedAt: now,
		serviceable: false,
		plan: "free",
		primary: { usedPercent: 100, resetAt: now + 5 * 60 * 60 * 1000 },
	};
}

function spentCodexFleetState(now: number, extra: Record<string, unknown> = {}) {
	return {
		stateVersion: 5,
		exhaustedUntilByProvider: {},
		exhaustedUntilByModel: {},
		lastProbeAtByProvider: {},
		invalidatedByProvider: {},
		usageByProvider: {
			"openai-codex": spentCodexUsage("openai-codex", now),
			"openai-codex-account-2": spentCodexUsage("openai-codex-account-2", now),
			"openai-codex-account-3": spentCodexUsage("openai-codex-account-3", now),
			...extra,
		},
		lastSwitches: [],
	};
}

test("two spent siblings cannot rotate onto each other for ever while a live account waits", async () => {
	const now = Date.now();
	const t = setup({
		accounts: SPENT_CODEX_FLEET,
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { pendingPollMs: 25, providerOrder: ["openai-codex", "anthropic"] },
		seedState: spentCodexFleetState(now),
	});
	await t.fire("session_start");
	await t.fire("agent_start");

	await finishError(
		t,
		"openai-codex",
		"gpt-5.5",
		"Codex error: The usage limit has been reached",
	);
	// Long enough for a 25 ms poll to make a dozen hops if nothing bounds it.
	await wait(500);

	const switches = t.rec.setModels;
	// Each spent sibling is owed exactly one attempt — its meter is a forecast, and a forecast is
	// worth one request. Rotating onto it IS that request's worth of doubt, spent.
	const perAccount = new Map<string, number>();
	for (const target of switches) {
		const provider = target.split("/")[0];
		perAccount.set(provider, (perAccount.get(provider) ?? 0) + 1);
	}
	for (const [provider, count] of perAccount) {
		assert.ok(
			count <= 1,
			`no account may be rotated onto twice in one chain; ${provider} was chosen ${count} times (${switches.join(", ")})`,
		);
	}
	assert.ok(
		switches.some((target) => target.startsWith("anthropic/")),
		`the live account must be reached once the family is exhausted; got: ${switches.join(", ")}`,
	);
	assert.ok(
		t.rec.continueCalls.length >= 1,
		"and the interrupted task must actually be resumed there",
	);
	// Not merely finite: direct. A wait that has to walk every spent slot in the family before it
	// reaches the account it can actually use is a minute of switching for nothing, and on a fleet
	// of seven Codex slots it would spend the whole hop budget getting there.
	assert.ok(
		switches.length <= 3,
		`the live account must be reached without walking the spent ones; got: ${switches.join(", ")}`,
	);
	await t.fire("session_shutdown");
});

test("the resume timer only rotates onto an account it could actually resume on", async () => {
	// The dispatch that follows a timer rotation refuses to resume onto a cooling account — so
	// rotating onto one tests nothing and changes nothing, it just moves the session sideways.
	// Everywhere a request is genuinely sent, a forecast-spent sibling still gets its attempt.
	const now = Date.now();
	const t = setup({
		accounts: SPENT_CODEX_FLEET,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { pendingPollMs: 25 },
		seedState: spentCodexFleetState(now),
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	const before = t.rec.setModels.length;

	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Codex error: The usage limit has been reached",
	);
	await wait(400);

	const chosen = t.rec.setModels.slice(before);
	const spent = chosen.filter((target) => target.startsWith("openai-codex"));
	assert.ok(
		spent.length <= 1,
		`at most the one sibling that gets a real request may be tried; got: ${chosen.join(", ")}`,
	);
	assert.ok(
		t.ctx.model.provider === "anthropic" ||
			chosen.some((target) => target.startsWith("anthropic/")),
		`and the session must land somewhere it can actually work; got current ${t.ctx.model.provider}/${t.ctx.model.id}, switches: ${chosen.join(", ")}`,
	);
	await t.fire("session_shutdown");
});

test("a rotation that reaches nothing usable stops instead of polling for ever", async () => {
	// Same fleet, but the Anthropic account is spent too — so there is genuinely nowhere to go.
	// The wait itself must then be finite and say so, rather than switching account every second
	// until the user kills the session.
	const now = Date.now();
	const t = setup({
		accounts: SPENT_CODEX_FLEET,
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { pendingPollMs: 25, maxAutoContinuesPerPrompt: 2 },
		seedState: spentCodexFleetState(now, {
			anthropic: {
				provider: "anthropic",
				family: "anthropic",
				fetchedAt: now,
				serviceable: false,
				primary: { usedPercent: 100, resetAt: now + 5 * 60 * 60 * 1000 },
			},
		}),
	});
	await t.fire("session_start");
	await t.fire("agent_start");

	await finishError(
		t,
		"openai-codex",
		"gpt-5.5",
		"Codex error: The usage limit has been reached",
	);
	await wait(500);

	const settled = t.rec.setModels.length;
	assert.ok(
		settled <= 4,
		`a hopeless fleet must stop rotating, not keep switching; got ${settled} switches (${t.rec.setModels.join(", ")})`,
	);
	await wait(300);
	assert.equal(
		t.rec.setModels.length,
		settled,
		"and once stopped it must stay stopped",
	);
	// Parking is the right answer — but it has to be said, or a session that has quietly stopped
	// looks exactly like one that is about to do something.
	assert.ok(
		t.rec.notifies.some((message) =>
			/all accounts are cooling down\. This session will retry automatically/.test(message),
		),
		`the user must be told the session is waiting, and for how long; got: ${t.rec.notifies.join(" | ")}`,
	);
	await t.fire("session_shutdown");
});

test("one /multi-account stop is enough to end a rotation", async () => {
	const now = Date.now();
	const t = setup({
		accounts: SPENT_CODEX_FLEET,
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { pendingPollMs: 25 },
		seedState: spentCodexFleetState(now, {
			anthropic: {
				provider: "anthropic",
				family: "anthropic",
				fetchedAt: now,
				serviceable: false,
				primary: { usedPercent: 100, resetAt: now + 5 * 60 * 60 * 1000 },
			},
		}),
	});
	try {
		await t.fire("session_start");
		await t.fire("agent_start");
		await finishError(
			t,
			"openai-codex",
			"gpt-5.5",
			"Codex error: The usage limit has been reached",
		);
		await wait(80);

		// The state file is shared by every fixture in this process, and an earlier fixture's
		// session may still write its own pending marker there. Judge this session by the marker
		// it armed itself, identified by owner, rather than by whatever marker the file holds.
		const armed = t.readState();
		const ownOwner = armed.pendingOwner;
		assert.ok(
			typeof ownOwner === "string" && armed.pendingFrom,
			`precondition: this session armed its own retry before stop; got ${JSON.stringify({ pendingFrom: armed.pendingFrom, pendingOwner: ownOwner })}`,
		);

		await t.command("stop");
		const atStop = t.rec.setModels.length;
		await wait(300);

		assert.equal(
			t.rec.setModels.length,
			atStop,
			`stop must take on the first attempt; ${t.rec.setModels.length - atStop} further switches happened`,
		);
		const after = t.readState();
		assert.ok(
			after.pendingOwner !== ownOwner || (!after.pendingFrom && !after.pendingReason),
			`and nothing this session owns may be left armed to restart it; got ${JSON.stringify({ pendingFrom: after.pendingFrom, pendingReason: after.pendingReason, pendingOwner: after.pendingOwner })}`,
		);
		if (after.pendingOwner === undefined) {
			assert.equal(after.pendingFrom, undefined, "an ownerless marker would read as this session's");
		}
	} finally {
		await t.fire("session_shutdown");
	}
});

// ---------------------------------------------------------------------------
// Compaction that walked the whole fleet
//
// Also recorded: 98 consecutive compaction failures — "insufficient balance", "requires a
// subscription", "no endpoints found", "does not exist or you do not have access" — because the
// summary was offered to every account in the rotation in turn, each with the full hang bound of
// its own, while the user watched "Compacting context…".
// ---------------------------------------------------------------------------

test("a routed compaction asks a few accounts, not the whole fleet", async () => {
	const asked: string[] = [];
	const t = setup({
		accounts: {
			"openai-codex": { type: "oauth", access: "c1", refresh: "r1", accountId: "codex-1" },
			"openai-codex-account-2": { type: "oauth", access: "c2", refresh: "r2", accountId: "codex-2" },
			"openai-codex-account-3": { type: "oauth", access: "c3", refresh: "r3", accountId: "codex-3" },
			anthropic: { type: "oauth", access: "a1", refresh: "ar1" },
			"anthropic-account-2": { type: "oauth", access: "a2", refresh: "ar2" },
			openrouter: { type: "api_key", key: "or-key" },
			zai: { type: "api_key", key: "zai-key" },
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { compactionWatchdogMs: 60 },
		compactFn: (_preparation, model) => {
			asked.push((model as any).provider);
			return Promise.reject(new Error("500 the server had an error"));
		},
	});

	const result = await t.fire("session_before_compact", {
		reason: "threshold",
		preparation: { messagesToSummarize: [], firstKeptEntryId: "e1", tokensBefore: 250000 },
		signal: { aborted: false },
	});

	assert.ok(
		asked.length <= 3,
		`a compaction must not walk seven accounts; it asked ${asked.length} (${asked.join(", ")})`,
	);
	assert.ok(asked.length > 0, "and it must genuinely try");
	assert.equal(result?.cancel, true, "with nothing to summarize on, it cancels rather than hangs");
	await t.fire("session_shutdown");
});

test("an account with no balance is not asked to summarize again five seconds later", async () => {
	const asked: string[] = [];
	const t = setup({
		accounts: {
			"openai-codex": { type: "oauth", access: "c1", refresh: "r1", accountId: "codex-1" },
			anthropic: { type: "oauth", access: "a1", refresh: "ar1" },
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { compactionWatchdogMs: 60 },
		compactFn: (_preparation, model) => {
			asked.push((model as any).provider);
			return Promise.reject(
				new Error('401: {"type":"CreditsError","message":"Insufficient balance."}'),
			);
		},
	});
	const preparation = {
		messagesToSummarize: [],
		firstKeptEntryId: "e1",
		tokensBefore: 250000,
	};

	await t.fire("session_before_compact", {
		reason: "threshold",
		preparation,
		signal: { aborted: false },
	});
	const firstPass = [...asked];
	assert.ok(
		firstPass.includes("anthropic"),
		`the first pass must have tried it; got: ${firstPass.join(", ")}`,
	);

	asked.length = 0;
	await t.fire("session_before_compact", {
		reason: "threshold",
		preparation,
		signal: { aborted: false },
	});
	assert.equal(
		asked.includes("anthropic"),
		false,
		`an empty wallet does not refill in seconds; it was asked again: ${asked.join(", ")}`,
	);
	await t.fire("session_shutdown");
});

test("interrupted native checkpoint diagnostics distinguish the source and scheduled retries without provider prose", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	try {
		const start = readDebugLog().length;
		for (const interruption of ["escape", "deadline", "extension", undefined]) {
			const controller = new AbortController();
			await t.fire("session_before_compact", { reason: "threshold", preparation: {}, signal: controller.signal });
			if (interruption === "escape" || interruption === "deadline") {
				controller.abort(Object.assign(new Error("private-cause-sentinel"), {
					name: interruption === "deadline" ? "CompactionTimeoutError" : "Error", source: interruption,
				}));
			}
			await t.fire("session_compact_failed", { reason: "threshold", fromExtension: false, summaryRetries: 2,
				aborted: interruption === "escape" || interruption === "extension", interruption,
				errorMessage: interruption ? undefined : "private-cause-sentinel" });
		}
		const events = readDebugLog().slice(start).filter(e => ["compaction_end", "compaction_retries"].includes(e.kind));
		assert.deepEqual(events.filter(e => e.kind === "compaction_end").map(e => [e.outcome, e.interruption]), [
			["aborted", "escape"], ["timeout", "deadline"], ["aborted", "extension"], ["failed", undefined],
		]);
		assert.deepEqual(events.filter(e => e.kind === "compaction_retries").map(e => e.scheduled), [2, 2, 2, 2]);
		assert.doesNotMatch(JSON.stringify(events), /private-cause-sentinel/);
	} finally { await t.fire("session_shutdown"); }
});

test("issue122: only an attributable native quota refusal writes a compaction cooldown", async () => {
	const provider='kimi-coding', sibling='kimi-coding-account-2';
	const t=setup({accounts:{[provider]:{type:'api_key',key:'fixture-a'},[sibling]:{type:'api_key',key:'fixture-b'}},current:{provider:sibling,id:'k3.1-pro'},config:{autoContinue:false,cooldownMs:60000}});
	const base={reason:'manual',fromExtension:false,willRetry:false,aborted:false};
	const requestModel={provider,id:'k3.1-pro'},errorMessage='Turn prefix summarization failed: HTTP 429 exceeded_current_quota_error';
	try {
		for (const event of [{...base,errorMessage},{...base,requestModel,aborted:true,errorMessage},{...base,fromExtension:true,requestModel,errorMessage},{...base,requestModel,errorMessage:'403 permission denied'},{...base,requestModel,errorMessage:'HTTP 400 invalid value 429'},{...base,requestModel,errorMessage:'This content was flagged for possible cybersecurity risk. HTTP 429'}]) {
			await t.fire('session_compact_failed',event);
			assert.equal(t.readState().limitRefusalByProvider?.[provider],undefined);
		}
		await t.fire('session_compact_failed',{...base,requestModel,errorMessage});
		const fence=t.readState().limitRefusalByProvider?.[provider]; assert.ok(fence?.retryAt>Date.now(),'persist confirmed native quota refusal');
		assert.equal(t.readState().limitRefusalByProvider[sibling],undefined,'the selected model is not the failed request');
		assert.deepEqual(t.rec.setModels,[]); assert.equal(t.rec.compacts.length,0,'no automatic replay');
	} finally { await t.fire('session_shutdown'); }
});

test("compaction recovery subscribes to Pi's public failure event, not its internal event", () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	assert.equal(t.hasHandler("session_compact_failed"), true);
	assert.equal(t.hasHandler("compaction_end"), false);
});

test("a compaction that answers through neither callback does not switch the guard off", async () => {
	// A cancelled compaction reports through `session_compact_failed`; `onComplete`/`onError` may
	// never fire. The in-flight flag is the only thing gating the next request, so leaving it set costs
	// the session every remaining summary — the context then grows until nothing can be sent.
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { compactionWatchdogMs: 30 },
		compactSilent: true,
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1, "the guard asked for a summary");

	await wait(200);
	assert.ok(
		readDebugLog().some((entry) => entry.kind === "context_guard_compaction_unanswered"),
		"an unanswered compaction must be written off rather than blocking every later one",
	);
	assert.equal(
		t.rec.sent.length,
		1,
		"an unanswered compaction must still resume the interrupted task",
	);
	await t.fire("session_shutdown");
});

for (const refusal of [
	'Compaction failed: Turn prefix summarization failed: {"detail":"Unable to verify Daybreak Blue access. Please try again."}',
	"Compaction failed: Codex error: This content was flagged for possible cybersecurity risk.",
]) test("access-refused guard compaction pauses automatic replay without stranding new user input: " + refusal, async () => {
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { compactionWatchdogMs: 30 },
		compactSilent: true,
	});
	const realNow = Date.now;
	const logBefore = readDebugLog().length;
	try {
		t.ctx.model.contextWindow = 272_000;
		t.ctx.getSystemPrompt = () => "";
		await t.fire("context", { messages: bigConversation(50) });
		t.setIdle(true);
		await t.fire("agent_settled", {});
		assert.equal(t.rec.compacts.length, 1);
		const modelsBeforeFailure = [...t.rec.setModels];
		await t.fire("session_compact_failed", {
			reason: "manual", aborted: false, willRetry: false, fromExtension: false, errorMessage: refusal,
		});
		// Pi may deliver both its public event and the initiating callback. Cleanup/reporting
		// must be idempotent; neither boundary may schedule another model request.
		(t.rec.compacts[0].onError as (error: Error) => void)(new Error(refusal));
		await wait(100);
		assert.equal(t.rec.sent.length, 0);
		assert.equal(t.rec.continueCalls.length, 0);
		assert.deepEqual(t.rec.setModels, modelsBeforeFailure);
		assert.equal(t.rec.notifies.filter(text => /History is unchanged/.test(text)).length, 1);
		assert.equal(readDebugLog().slice(logBefore).some(entry => entry.kind === "context_guard_compaction_unanswered"), false);

		const afterBackoff = realNow() + 125_000;
		Date.now = () => afterBackoff;
		await t.fire("context", { messages: bigConversation(50) });
		await t.fire("agent_settled", {});
		assert.equal(t.rec.compacts.length, 1, "time passing alone cannot replay a provider access/policy refusal");
		assert.equal((await t.fire("input", { source: "interactive", text: "New diagnostic request" })).action, "continue");
		await t.fire("context", { messages: bigConversation(50) });
		await t.fire("agent_settled", {});
		assert.equal(t.rec.compacts.length, 2, "genuine owner input is not stranded behind the paused guard");
		assert.deepEqual(t.rec.setModels, modelsBeforeFailure, "access verification does not invalidate credentials or rotate accounts");
	} finally {
		Date.now = realNow;
		await t.fire("session_shutdown");
	}
});

test("a native access refusal pauses later guard demand even when no guard compaction was in flight", async () => {
	const t = setup({ current: { provider: "openai-codex-account-2", id: "gpt-5.5" }, compactSilent: true });
	try {
		t.ctx.model.contextWindow = 272_000;
		t.ctx.getSystemPrompt = () => "";
		await t.fire("session_compact_failed", {
			reason: "manual", aborted: false, willRetry: false, fromExtension: false,
			errorMessage: "Turn prefix summarization failed: Unable to verify Daybreak Blue access. Please try again.",
		});
		await t.fire("context", { messages: bigConversation(50) });
		t.setIdle(true);
		await t.fire("agent_settled", {});
		assert.equal(t.rec.compacts.length, 0);
		assert.equal(t.rec.sent.length, 0);
		assert.equal(t.rec.notifies.filter(text => /History is unchanged/.test(text)).length, 1);
	} finally { await t.fire("session_shutdown"); }
});

for (const refusal of [
	"Unable to verify Daybreak Blue access. Please try again.",
	"This content was flagged for possible cybersecurity risk.",
]) test("routed compaction never hops accounts after an access/policy refusal: " + refusal, async () => {
	const asked: string[] = [];
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "fixture-only" },
		compactFn: async (_preparation, model) => { asked.push(model.provider); throw new Error(refusal); },
	});
	try {
		const result = await t.fire("session_before_compact", {
			reason: "manual", preparation: { messagesToSummarize: [], firstKeptEntryId: "e1", tokensBefore: 250000 },
			signal: { aborted: false },
		});
		assert.equal(result?.cancel, true);
		assert.equal(asked.length, refusal.startsWith("Unable to verify") ? 3 : 1, "temporary verification gets two bounded retries; policy denial gets none");
		assert.equal(new Set(asked).size, 1, "recovery never hops accounts after verification/policy failure");
		assert.equal(t.rec.notifies.filter(text => /History is unchanged/.test(text)).length, 1);
	} finally { await t.fire("session_shutdown"); }
});

test("a temporary routed Daybreak outage recovers on the identical provider and preserves native continuation", async () => {
	const asked: any[][] = [];
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "fixture-only" },
		compactFn: async (...args) => { asked.push(args); if(asked.length===1)throw new Error("Unable to verify Daybreak Blue access. Please try again.");return COMPACTION_SUMMARY; },
	});
	try {
		const modelsBefore=[...t.rec.setModels];
		const result=await t.fire("session_before_compact", {reason:"manual",preparation:{messagesToSummarize:[],firstKeptEntryId:"e1",tokensBefore:250000},signal:{aborted:false}});
		assert.equal(result?.compaction?.summary,COMPACTION_SUMMARY.summary);
		assert.equal(asked.length,2);assert.deepEqual(asked[1],asked[0],"captured model/auth/input/signal cannot drift between retries");
		assert.deepEqual(t.rec.setModels,modelsBefore);assert.equal(t.rec.notifies.some(text=>/automatic.*paused/.test(text)),false);
	} finally {await t.fire("session_shutdown");}
});

test("a verification retry cannot outlive the routed watchdog or jump to another account", async () => {
	const asked:string[]=[];
	const t=setup({current:{provider:"openai-codex-account-2",id:"gpt-5.5"},seedCooldownsMsFromNow:{"openai-codex-account-2":60*60*1000},compactionAuth:{ok:true,apiKey:"fixture-only"},config:{compactionWatchdogMs:30},compactFn:async (_preparation,model)=>{asked.push(model.provider);throw new Error("Unable to verify Daybreak Blue access. Please try again.");}});
	try {
		const result=await t.fire("session_before_compact",{reason:"manual",preparation:{messagesToSummarize:[],firstKeptEntryId:"e1",tokensBefore:250000},signal:{aborted:false}});
		assert.equal(result?.cancel,true);assert.equal(asked.length,1);
		await wait(60);assert.equal(asked.length,1,"aborted backoff cannot start an orphaned summary");
	} finally {await t.fire("session_shutdown");}
});

test("a failed guard compaction clears demand and backs off before retrying", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { compactionWatchdogMs: 30 },
		compactSilent: true,
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1, "the guard asks once");

	// Pi >=0.84.3 emits this public extension event on cancellation even when the callbacks
	// supplied to ctx.compact() never fire.
	await t.fire("session_compact_failed", {
		reason: "manual",
		aborted: true,
		willRetry: false,
		fromExtension: false,
	});
	await wait(0);
	assert.equal(
		t.rec.sent.length,
		1,
		"a cancelled guard compaction must still resume the interrupted task",
	);
	await t.fire("context", { messages: bigConversation(50) });
	await t.fire("agent_settled", {});
	assert.equal(
		t.rec.compacts.length,
		1,
		"the next settled boundary must not immediately repeat a failed compaction",
	);
	await t.fire("session_shutdown");
});

test("an unanswered guard compaction still resumes the interrupted task", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { compactionWatchdogMs: 30 },
		compactSilent: true,
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1, "the guard asked for a summary");

	await wait(200);
	assert.ok(
		readDebugLog().some((entry) => entry.kind === "context_guard_compaction_unanswered"),
		"an unanswered compaction must be written off rather than blocking every later one",
	);
	assert.equal(
		t.rec.sent.length,
		1,
		"a hung summarizer must not leave the session parked in Working",
	);
	await t.fire("session_shutdown");
});

// ---------------------------------------------------------------------------
// The governor
//
// Eight separate entries in this changelog fix the same shape: an automatic mechanism that ran
// without progress and could not be stopped. "Runaway failover loop that could freeze the
// machine", "Escape did not stop the loop", "API-key providers no longer loop forever on a dead
// key", "a session/rate limit is no longer hot-retried every second", "Compaction no longer
// leaves 'Compacting context…' spinning forever", "a refusal that cannot be classified no longer
// strands the session forever", "the stuck-resume watchdog now ACTS instead of only warning",
// and the 275-switch rotation. Every one was fixed in its own path, and the next path was
// unbounded again by default.
//
// These tests are deliberately about the INVARIANT rather than any of those paths, because a
// test per path is what has already been tried eight times.
// ---------------------------------------------------------------------------

/**
 * A fleet the size of a real one — fifteen accounts across six vendors — so a rotation always has
 * somewhere else to go and the governor is the only thing that can end the sequence.
 */
const WIDE_FLEET: Account = {
	anthropic: { type: "oauth", access: "a1", refresh: "r1" },
	"anthropic-account-2": { type: "oauth", access: "a2", refresh: "r2" },
	"openai-codex": { type: "oauth", access: "c1", refresh: "r3", accountId: "codex-1" },
	"openai-codex-account-2": { type: "oauth", access: "c2", refresh: "r4", accountId: "codex-2" },
	"openai-codex-account-3": { type: "oauth", access: "c3", refresh: "r5", accountId: "codex-3" },
	"openai-codex-account-4": { type: "oauth", access: "c4", refresh: "r7", accountId: "codex-4" },
	"openai-codex-account-5": { type: "oauth", access: "c5", refresh: "r8", accountId: "codex-5" },
	"openai-codex-account-6": { type: "oauth", access: "c6", refresh: "r9", accountId: "codex-6" },
	"openai-codex-account-7": { type: "oauth", access: "c7", refresh: "r10", accountId: "codex-7" },
	"kimi-coding": { type: "api_key", key: "k1" },
	"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "r6" },
	cursor: { type: "oauth", access: "cu", refresh: "r11" },
	openrouter: { type: "api_key", key: "or" },
	zai: { type: "api_key", key: "z" },
	minimax: { type: "api_key", key: "m" },
};

test("a session that acts and acts without a single request reaching a provider stops itself", async () => {
	const createdFrom = Date.now();
	const t = setup({
		accounts: WIDE_FLEET,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		// Cooldowns expire at once, so there is always another account to move to. That is the
		// shape of the bug: never out of options, never actually sending anything.
		config: { pendingPollMs: 25, cooldownMs: 1, maxAutoContinuesPerPrompt: 99 },
	});
	await t.fire("session_start");
	// One real request, so the governor knows this host reports requests at all. Without having
	// seen the signal work once it stays dormant on purpose — a safety stop that fires because it
	// cannot see is worse than the hang it was meant to prevent.
	t.beforeReq({ messages: [] });

	// Now drive failure after failure. Nothing here sends anything: the harness never emits a
	// provider request or response, which is precisely the state a spinning session is in.
	for (let i = 0; i < 20; i++) {
		await t.fire("agent_start");
		await finishError(
			t,
			t.ctx.model.provider,
			t.ctx.model.id,
			"You have hit your usage limit. Try again later.",
		);
		if (t.rec.notifies.some((message) => /has STOPPED itself/.test(message))) break;
	}

	assert.ok(
		t.rec.notifies.some((message) => /has STOPPED itself/.test(message)),
		`the session must stop itself rather than keep acting; got: ${t.rec.notifies.slice(-3).join(" | ")}`,
	);
	const stopped = readDebugLog().filter((entry) => entry.kind === "governor_stopped");
	assert.ok(stopped.length > 0, "and it must be recorded, not only shown");

	// Stopped means stopped: no timer, no queue, nothing armed to start it again.
	const settled = t.rec.setModels.length;
	await wait(250);
	assert.equal(
		t.rec.setModels.length,
		settled,
		"nothing may keep switching after the governor has stopped the session",
	);
	// The state file is shared with every earlier fixture in this process, and one of their
	// sessions may still write its own marker. Only a marker this session armed (its owner id is
	// stamped no earlier than this fixture was created) or an ownerless one counts against it.
	const left = t.readState();
	const ownerStamp = Number(String(left.pendingOwner ?? "").split(":")[1]);
	const armedHere = left.pendingOwner === undefined || !(ownerStamp < createdFrom);
	assert.ok(
		!armedHere || (left.pendingFrom === undefined && left.pendingReason === undefined),
		`and nothing may be left armed; got ${JSON.stringify({ pendingFrom: left.pendingFrom, pendingOwner: left.pendingOwner, createdFrom })}`,
	);
	await t.fire("session_shutdown");
});

test("stopping never eats the words the user typed", async () => {
	// A fresh prompt belongs in Pi's transcript, not in extension-owned memory. That makes the
	// message recoverable by the ordinary failed-turn handoff even if the user immediately stops
	// automation; `/multi-account stop` must not claim it consumed or returned text it never owned.
	const cooling: Record<string, number> = {};
	for (const provider of Object.keys(WIDE_FLEET)) cooling[provider] = 10 * 60 * 1000;
	const t = setup({
		accounts: WIDE_FLEET,
		// A single-slot provider on purpose: a family with a spare sibling always has one more
		// account to try, so the message would go out rather than be held.
		current: { provider: "openrouter", id: "glm-5.1" },
		config: { pendingPollMs: 25, maxAutoContinuesPerPrompt: 99 },
		seedCooldownsMsFromNow: cooling,
	});
	await t.fire("session_start");

	const input = await t.input("this sentence stays in Pi's transcript");
	assert.equal(input?.action, "continue", "Pi, not the extension, must own the message");
	assert.equal(t.rec.sent.length, 0, "the extension must not make a private copy");

	await t.command("stop");
	const stop = t.rec.notifies.at(-1) ?? "";
	assert.doesNotMatch(stop, /held .*not sent/i);
	await t.fire("session_shutdown");
});

test("a working session is never stopped by the governor", async () => {
	// The failure mode that would make this cure worse than the disease: stopping a healthy
	// session because the signals it watches were never emitted. Identical to the test above in
	// every respect but one — here the requests actually reach providers — so that difference is
	// the only thing that can explain the different outcome.
	const t = setup({
		accounts: WIDE_FLEET,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 25, cooldownMs: 1, maxAutoContinuesPerPrompt: 99 },
	});
	await t.fire("session_start");
	await t.fire("agent_start");

	for (let i = 0; i < 20; i++) {
		await t.fire("agent_start");
		// A real request goes out for each attempt, exactly as it would on a live host.
		t.beforeReq({ messages: [] });
		await finishError(
			t,
			t.ctx.model.provider,
			t.ctx.model.id,
			"You have hit your usage limit. Try again later.",
		);
	}

	assert.equal(
		t.rec.notifies.some((message) => /has STOPPED itself/.test(message)),
		false,
		`a session whose requests are reaching providers must never be stopped: ${t.rec.notifies.slice(-2).join(" | ")}`,
	);
	await t.fire("session_shutdown");
});

test("the governor stays dormant on a host that never reports requests", async () => {
	// Old and unusual Pi builds may emit neither hook. There, "no request was observed" means
	// "we cannot observe requests", and acting on it would break sessions that are perfectly fine.
	const t = setup({
		accounts: WIDE_FLEET,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 25, cooldownMs: 1, maxAutoContinuesPerPrompt: 99 },
	});
	await t.fire("session_start");
	// Deliberately no beforeReq(): this host never tells us a request happened.

	for (let i = 0; i < 20; i++) {
		await t.fire("agent_start");
		await finishError(
			t,
			t.ctx.model.provider,
			t.ctx.model.id,
			"You have hit your usage limit. Try again later.",
		);
	}

	assert.equal(
		t.rec.notifies.some((message) => /has STOPPED itself/.test(message)),
		false,
		"an invariant that cannot see its own signal must not act on it",
	);
	await t.fire("session_shutdown");
});

test("a user message re-enables everything the governor stopped", async () => {
	const t = setup({
		accounts: WIDE_FLEET,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 25, cooldownMs: 1, maxAutoContinuesPerPrompt: 99 },
	});
	await t.fire("session_start");
	t.beforeReq({ messages: [] });
	for (let i = 0; i < 20; i++) {
		await t.fire("agent_start");
		await finishError(
			t,
			t.ctx.model.provider,
			t.ctx.model.id,
			"You have hit your usage limit. Try again later.",
		);
		if (t.rec.notifies.some((message) => /has STOPPED itself/.test(message))) break;
	}
	assert.ok(t.rec.notifies.some((message) => /has STOPPED itself/.test(message)));

	await t.command("status");
	assert.ok(
		t.rec.notifies.at(-1)?.includes("Governor: STOPPED"),
		`status must be able to say the session stopped itself; got: ${t.rec.notifies.at(-1)}`,
	);

	// A stop the user cannot undo is a session they have to kill. Their next message is the undo.
	await t.input("carry on then");
	await t.command("status");
	assert.ok(
		t.rec.notifies.at(-1)?.includes("Governor: running"),
		`a user message must re-enable the machinery; got: ${t.rec.notifies.at(-1)}`,
	);
	await t.fire("session_shutdown");
});

test("session_start does not inject a private controller contract into Pi context", async () => {
 const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
 await t.fire("session_start");
 assert.equal(t.ctx.controllerProvider, undefined);
 assert.equal(t.rec.catalogSnapshots.length, 0, "no private catalog channel to another extension");
 await t.fire("session_shutdown");
});

test("an OAuth failure resolving after manual selection cannot revive the old continuation", async () => {
 const t=setup({current:{provider:'anthropic',id:'claude-opus-4-8'}});
 let release!: (value:any)=>void;
 let entered!: ()=>void;
 const started=new Promise<void>(resolve=>entered=resolve);
 t.ctx.modelRegistry.authStorage.forceRefreshProvider=async()=>{entered();return new Promise(resolve=>release=resolve);};
 const message=assistantError('anthropic','claude-opus-4-8','401 authentication token has been invalidated');
 const pending=t.fire('message_end',{message});
 await started;
 await t.command('next');
 const manual=t.ctx.model.provider+'/'+t.ctx.model.id;
 release({status:'refreshed'});
 await pending;
 t.setIdle(true);await t.fire('agent_end',{messages:[message]});
 assert.equal(t.ctx.model.provider+'/'+t.ctx.model.id,manual);
 assert.equal(t.rec.continueCalls.length,0,'a refresh from the old chain cannot resume work under a new manual selection');
 assert.equal(t.readState().pendingFrom,undefined);
 await t.fire('session_shutdown');
});

test("OAuth recovery cannot restart a session after shutdown",async()=>{
 const t=setup({current:{provider:'anthropic',id:'claude-opus-4-8'}});
 let release!:(value:any)=>void;let entered!:()=>void;
 const started=new Promise<void>(r=>entered=r);
 t.ctx.modelRegistry.authStorage.forceRefreshProvider=async()=>{entered();return new Promise(r=>release=r)};
 const message=assistantError('anthropic','claude-opus-4-8','401 authentication token has been invalidated');
 const pending=t.fire('message_end',{message});await started;await t.fire('session_shutdown');
 release({status:'refreshed'});await pending;t.setIdle(true);await t.fire('agent_end',{messages:[message]});
 assert.equal(t.rec.continueCalls.length,0);assert.equal(t.rec.sent.length,0);
});

test("late failure from a previously selected managed provider cannot move the user's current route",async()=>{
 const t=setup({current:{provider:'anthropic',id:'claude-opus-4-8'}});
 await t.command('next');const chosen=t.ctx.model.provider+'/'+t.ctx.model.id;const count=t.rec.setModels.length;
 await finishError(t,'anthropic','claude-opus-4-8','429 usage limit');
 assert.equal(t.ctx.model.provider+'/'+t.ctx.model.id,chosen);assert.equal(t.rec.setModels.length,count);assert.equal(t.rec.continueCalls.length,0);
 await t.fire('session_shutdown');
});

test("a delayed quota response cannot bench a replacement login", async () => {
 const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { showUsage: true } });
 const originalFetch = globalThis.fetch;
 let release!: (value: Response) => void;
 let entered!: () => void;
 const started = new Promise<void>(resolve => entered = resolve);
 globalThis.fetch = (async () => { entered(); return new Promise<Response>(resolve => release = resolve); }) as typeof fetch;
 try {
  const pending = t.command("usage refresh");
  await started;
  writeFileSync(AUTH, JSON.stringify({ anthropic: { type: "oauth", access: "replacement-access", refresh: "replacement-refresh" } }));
  release(new Response(JSON.stringify({ five_hour: { utilization: 100, resets_at: new Date(Date.now() + 3600000).toISOString() } }), { status: 200 }));
  await pending;
  assert.equal(t.readState().exhaustedUntilByProvider?.anthropic, undefined, "quota from the old login cannot exhaust the replacement");
  assert.equal(t.readState().usageByProvider?.anthropic, undefined);
 } finally { globalThis.fetch = originalFetch; await t.fire("session_shutdown"); }
});

test("a new session in the same host can recover after the previous session shut down", async () => {
 const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
 await t.fire("session_shutdown");
 await t.fire("session_start");
 const model = t.ctx.model;
 const before = t.rec.setModels.length;
 await finishError(t, model.provider, model.id, "429 usage limit");
 assert.ok(t.rec.setModels.length > before);
 await t.fire("session_shutdown");
});

test("concurrent OAuth recovery requests share one forced refresh", async () => {
 const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
 let release!: (value: any) => void;
 let entered!: () => void;
 let calls = 0;
 const started = new Promise<void>(resolve => entered = resolve);
 t.ctx.modelRegistry.authStorage.forceRefreshProvider = async () => { calls++; entered(); return new Promise(resolve => release = resolve); };
 const first = t.fire("message_end", { message: assistantError("anthropic", "claude-opus-4-8", "401 authentication token has been invalidated") });
 await started;
 const second = t.fire("message_end", { message: assistantError("anthropic", "claude-opus-4-8", "401 authentication token has been invalidated") });
 await t.fire("session_shutdown");
 assert.equal(calls, 1);
 release({ status: "refreshed" });
 await Promise.all([first, second]);
 assert.equal(t.rec.continueCalls.length, 0);
});


test("two extension instances retain each other's newly observed account failures", async () => {
 const a = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { autoContinue: false } });
 const b = setup({ current: { provider: "openai-codex-account-2", id: "gpt-5.5" }, config: { autoContinue: false } });
 await finishError(a, "anthropic", "claude-opus-4-8", "429 usage limit");
 const first = a.readState().exhaustedUntilByProvider.anthropic;
 await finishError(b, "openai-codex-account-2", "gpt-5.5", "429 usage limit");
 const state = b.readState();
 assert.equal(state.exhaustedUntilByProvider.anthropic, first);
 assert.ok(state.exhaustedUntilByProvider["openai-codex-account-2"] > Date.now());
 await a.fire("session_shutdown");
 assert.ok(a.readState().exhaustedUntilByProvider["openai-codex-account-2"] > Date.now());
 await b.fire("session_shutdown");
});

// 2026-10-08 unattended-session incident: exact normalized transport/model
// errors and real message_end(aborted) ordering, not only idealized agent_end.
for (const text of [
	"terminated (UND_ERR_SOCKET: connection closed before the response completed)",
	"UND_ERR_SOCKET",
	"WebSocket closed 1000",
	"upstream connect error or disconnect/reset before headers. retried and the latest reset reason: remote connection failure, transport failure reason: delayed connect error: Connection refused",
]) {
	test(`reliability: recover the specific transport failure ${text.slice(0, 40)} on the same route`, async () => {
		const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" } });
		try {
			await finishError(t, "anthropic", "claude-opus-4-8", text);
			assert.ok(t.readState().pendingFrom, "a transport failure must arm bounded same-route retry");
			assert.deepEqual(t.rec.setModels, [], "transport failures are not quota evidence");
			assert.equal(t.readState().exhaustedUntilByProvider?.anthropic, undefined);
		} finally { await t.fire("session_shutdown"); }
	});
}

test("an opaque Codex Bad Request retains response-status evidence without treating it as quota", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-6-astra" } });
	try {
		const start = readDebugLog().length;
		await t.fire("after_provider_response", { status: 400, headers: {} });
		await finishError(t, "openai-codex", "gpt-6-astra", '{"detail":"Bad Request"}');
		const events = readDebugLog().slice(start);
		assert.ok(events.some(e => e.kind === "foreground_provider_http_failure" && e.status === 400 && e.provider === "openai-codex"));
		assert.ok(events.some(e => e.kind === "assistant_error" && e.classified === "unhandled"));
		assert.ok(t.rec.notifies.some(n => /Bad Request.*not quota.*different model/i.test(n)), "explain the opaque refusal without claiming a root cause");
		assert.equal(t.readState().exhaustedUntilByProvider?.["openai-codex"], undefined);
		assert.deepEqual(t.rec.setModels, []);
	} finally { await t.fire("session_shutdown"); }
});

test("reliability: unsupported ChatGPT/Codex model is a model failure, not an unhandled dead end", async () => {
	const t = setup({ accounts: {
		"openai-codex": { type: "oauth", access: "a", refresh: "r", accountId: "base" },
		"openai-codex-account-2": { type: "oauth", access: "b", refresh: "s", accountId: "slot" },
	}, current: { provider: "openai-codex", id: "gpt-5.5" } });
	try {
		const start = readDebugLog().length;
		await finishError(t, "openai-codex", "gpt-5.5", `{"detail":"The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account."}`);
		assert.ok(readDebugLog().slice(start).some(e => e.kind === "assistant_error" && e.classified === "model"));
		assert.ok(t.rec.setModels.length > 0, "the unavailable model must not strand the task");
		assert.equal(t.readState().exhaustedUntilByProvider?.["openai-codex"], undefined, "only this account/model combination is unavailable");
	} finally { await t.fire("session_shutdown"); }
});

for (const fallback of [false, true]) {
	test(`reliability: injected continuation keeps its stuck watchdog (${fallback ? "seamless fallback" : "no continueAgent"})`, async () => {
		const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" },
			omitContinueAgent: !fallback, continueThrows: fallback ? "Cannot continue from message role: assistant" : undefined,
			config: { stuckWatchdogMs: 30 } });
		try {
			await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
			assert.equal(t.rec.sent.length, 1);
			await t.fire("before_agent_start", {}); await t.fire("agent_start", {}); t.setIdle(false);
			await wait(80);
			assert.equal(t.rec.aborts, 1, "a silently streaming injected recovery must have a live watchdog");
		} finally { await t.fire("session_shutdown"); }
	});
}

test("reliability: a pre-existing running tool remains protected when injected recovery starts", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, omitContinueAgent: true,
		config: { stuckWatchdogMs: 30 } });
	try {
		await t.fire("tool_execution_start", {});
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
		await t.fire("before_agent_start", {}); await t.fire("agent_start", {}); t.setIdle(false);
		await wait(80);
		assert.equal(t.rec.aborts, 0, "watch ownership must not erase an actual running tool");
		await t.fire("tool_execution_end", {});
	} finally { await t.fire("session_shutdown"); }
});

test("reliability: aborted assistant output does not clear a provider cooldown", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	try {
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
		const before = t.readState().exhaustedUntilByProvider.anthropic;
		await t.fire("message_end", { message: { ...okAssistant("anthropic", "claude-opus-4-8"), stopReason: "aborted" } });
		assert.equal(t.readState().exhaustedUntilByProvider.anthropic, before, "partial aborted output is not proof of provider health");
	} finally { await t.fire("session_shutdown"); }
});

test("reliability: aborted output cannot erase consecutive recovery failures", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, continueThrows: "network exploded mid-resume" });
	try {
		for (let i = 0; i < 3; i++) {
			await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
			await t.fire("message_end", { message: { ...okAssistant(t.ctx.model.provider, t.ctx.model.id), stopReason: "aborted" } });
		}
		assert.ok(t.rec.notifies.some(n => /failed 3.*safe mode/.test(n)), "three failed recoveries must still trip the breaker");
	} finally { await t.fire("session_shutdown"); }
});

for (const replacement of [false, true]) {
	test(`reliability: rejected guard wake restores its budget and ${replacement ? "cannot outlive new owner input" : "retries once accepted"}`, async () => {
		const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" }, compactSilent: true,
			sendUserMessageRejects: 1, config: { maxAutoContinuesPerPrompt: 1, pendingPollMs: 25 } });
		try {
			t.ctx.model.contextWindow = 272_000; t.ctx.getSystemPrompt = () => "";
			await t.fire("context", { messages: bigConversation(50) }); await t.fire("agent_settled", {});
			(t.rec.compacts[0].onComplete as (result: unknown) => void)({ summary: "complete" });
			await wait(5);
			if (replacement) await t.input("new owner task");
			await wait(90);
			assert.equal(t.rec.sent.length, replacement ? 1 : 2);
			assert.ok(!t.rec.notifies.some(n => /budget.*spent/.test(n)), "rejected submission is not an accepted continuation");
		} finally { await t.fire("session_shutdown"); }
	});
}

test("reliability: an asynchronous threshold wake rejection retries after the native boundary", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" }, sendMessageRejects: 1,
		config: { maxAutoContinuesPerPrompt: 1, pendingPollMs: 25 } });
	try {
		await t.fire("agent_start", {}); await fireCompact(t); t.setIdle(true);
		await wait(90);
		assert.equal(continuations(t).length, 1, "the first submission was attempted synchronously");
		assert.equal(t.rec.sent.length, 1, "the rejected queue submission must be retried at the idle boundary");
	} finally { await t.fire("session_shutdown"); }
});

test("reliability: lifetime continuation limit remains enforced but is visibly explained", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { maxAutoContinuesPerPrompt: 1 } });
	try {
		await t.fire("agent_start", {}); await fireCompact(t); await t.fire("before_agent_start", {});
		await fireCompact(t); await fireCompact(t);
		assert.equal(continuations(t).length, 1);
		assert.equal(t.rec.notifies.filter(n => /continuation budget.*1\/1/i.test(n)).length, 1);
		assert.ok(t.rec.statuses.some(s => s.key === "multi-account-recovery" && /paused/i.test(s.value ?? "")));
		await t.input("continue original work");
		assert.ok(t.rec.statuses.some(s => s.key === "multi-account-recovery" && s.value === undefined));
	} finally { await t.fire("session_shutdown"); }
});

for (const cancel of [false, true]) {
	test(`reliability: routed compaction auth lookup is ${cancel ? "immediately cancellable" : "inside the attempt budget"}`, async () => {
		let release: (value: unknown) => void = () => {};
		let summaries = 0;
		const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" },
			seedCooldownsMsFromNow: { anthropic: 60000 }, config: { compactionWatchdogMs: 25 },
			compactFn: async () => { summaries++; return { summary: "late forbidden summary" }; } });
		const controller = new AbortController();
		t.ctx.modelRegistry.getApiKeyAndHeaders = () => new Promise(resolve => { release = resolve; });
		const pending = t.fire("session_before_compact", { preparation: { previousSummary: "old checkpoint" }, signal: controller.signal });
		try {
			await wait(5);
			if (cancel) controller.abort();
			const result = await Promise.race([pending, wait(80).then(() => undefined)]);
			assert.equal(result?.cancel, true, "an uncooperative auth lookup must not retain compaction forever");
			assert.equal(summaries, 0);
			release({ ok: true, apiKey: "synthetic-only" }); await pending; await wait(5);
			assert.equal(summaries, 0, "late auth cannot grant a cancelled attempt permission to summarize");
		} finally {
			controller.abort(); release({ ok: false }); await pending; await t.fire("session_shutdown");
		}
	});
}

const UNSUPPORTED_SOL = `Codex error: The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.`;

test("reliability: failed guard wake never claims a successful checkpoint", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-6.1-sol" }, compactSilent: true });
	try {
		t.ctx.model.contextWindow = 272_000; t.ctx.getSystemPrompt = () => "";
		await t.fire("context", { messages: bigConversation(50) }); await t.fire("agent_settled", {});
		await t.fire("session_compact_failed", { reason: "manual", errorMessage: "Summary transport failed", fromExtension: false });
		await wait(5);
		assert.equal(t.rec.sent.length, 1);
		assert.match(t.rec.sent[0].prompt, /history is unchanged/i);
		assert.doesNotMatch(t.rec.sent[0].prompt, /history above was just compacted/i);
	} finally { await t.fire("session_shutdown"); }
});

test("reliability: native summary model rejection is attributed to its actual request before waking", async () => {
	const t = setup({ accounts: {
		"openai-codex": { type: "oauth", access: "a", refresh: "r", accountId: "base" },
		"openai-codex-account-2": { type: "oauth", access: "b", refresh: "s", accountId: "slot" },
	}, hostCodexModels: ["gpt-6.1-sol"], current: { provider: "openai-codex", id: "gpt-6.1-sol" }, compactSilent: true });
	try {
		t.ctx.model.contextWindow = 272_000; t.ctx.getSystemPrompt = () => "";
		await t.fire("context", { messages: bigConversation(50) }); await t.fire("agent_settled", {});
		await t.fire("session_before_compact", { reason: "manual", preparation: {}, signal: new AbortController().signal });
		// Pi 0.85.1 does not expose summary request.model in its payload callback.
		await t.fire("session_compact_failed", { reason: "manual", errorMessage: UNSUPPORTED_SOL, fromExtension: false,
			requestModel: { provider: "openai-codex", id: "gpt-6.1-sol" } });
		(t.rec.compacts[0].onError as (error: Error) => void)(new Error(UNSUPPORTED_SOL));
		await wait(10);
		assert.ok(t.readState().exhaustedUntilByModel?.["openai-codex/gpt-6.1-sol"] > Date.now());
		assert.equal(t.readState().exhaustedUntilByProvider?.["openai-codex"], undefined);
		assert.equal(t.ctx.model.provider, "openai-codex-account-2", "resume must not dispatch the explicitly rejected route");
		assert.equal(t.rec.sent.length, 1, "public failure and callback cannot double-submit");
		assert.match(t.rec.sent[0].prompt, /history is unchanged/i);
	} finally { await t.fire("session_shutdown"); }
});

test("reliability: summary refusal without request provenance pauses instead of blaming the selected model", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-6.1-sol" }, compactSilent: true });
	try {
		t.ctx.model.contextWindow = 272_000; t.ctx.getSystemPrompt = () => "";
		await t.fire("context", { messages: bigConversation(50) }); await t.fire("agent_settled", {});
		await t.fire("session_compact_failed", { reason: "manual", errorMessage: UNSUPPORTED_SOL, fromExtension: false });
		await wait(5);
		assert.equal(t.rec.sent.length, 0, "unknown failed route is not permission to replay or change credentials");
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(t.readState().exhaustedUntilByModel?.["openai-codex/gpt-6.1-sol"], undefined);
		assert.ok(t.rec.notifies.some(n => /unsupported|unavailable.*model|model.*unavailable/i.test(n)));
	} finally { await t.fire("session_shutdown"); }
});

test("reliability: routed summary remembers exact unsupported routes across later compactions", async () => {
	const asked: string[] = [];
	const t = setup({ accounts: {
		anthropic: ONE_ACCOUNT.anthropic,
		"openai-codex": { type: "oauth", access: "a", refresh: "r", accountId: "base" },
	}, current: { provider: "anthropic", id: "claude-opus-4-8" }, hostCodexModels: ["gpt-6.1-sol"],
		seedCooldownsMsFromNow: { anthropic: 60000 }, compactionAuth: { ok: true, apiKey: "synthetic-only" },
		compactFn: async (_preparation, model) => { asked.push(`${model.provider}/${model.id}`); throw new Error(UNSUPPORTED_SOL); } });
	try {
		const event = { reason: "manual", preparation: { previousSummary: "OLD_CHECKPOINT" }, signal: new AbortController().signal };
		assert.equal((await t.fire("session_before_compact", event))?.cancel, true);
		assert.equal(asked.length, 1);
		assert.ok(t.readState().exhaustedUntilByModel?.[asked[0]] > Date.now());
		assert.equal((await t.fire("session_before_compact", event))?.cancel, true);
		assert.equal(asked.filter(route => route === asked[0]).length, 1,
			`the next summary cannot offer an already rejected route again: ${JSON.stringify(asked)}`);
		assert.equal(t.readState().exhaustedUntilByProvider?.["openai-codex"], undefined);
	} finally { await t.fire("session_shutdown"); }
});

// Owner-reported QA incident: quota metadata is not an inference-success receipt.
test("quota QA: a fresh allowed snapshot cannot erase a later inference refusal", async () => {
	const now = Date.now();
	const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { showUsage: false }, seedState: { stateVersion: 5, usageByProvider: {
			anthropic: { provider: "anthropic", family: "anthropic", fetchedAt: now, serviceable: true,
				primary: { usedPercent: 0, resetAt: now + 3600_000 } },
		} } });
	try {
		await finishError(t, "anthropic", "claude-opus-4-8", "You have hit your usage limit. Try again in ~5803 min.");
		await t.command("status");
		assert.ok(t.readState().exhaustedUntilByProvider?.anthropic > Date.now(), "a cached allowed verdict must not reopen the refused route");
		assert.match(t.rec.notifies.at(-1)!, /reported reset.*96h 43m|provider estimate.*96h 43m/i,
			"the provider horizon must be distinct from the capped next check");
		const carried = t.readState();
		const second = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" },
			config: { showUsage: false }, seedState: carried });
		try {
			await second.command("status");
			assert.ok(second.readState().exhaustedUntilByProvider?.anthropic > Date.now(), "a new process must retain the refusal, not re-trust the meter");
		} finally { await second.fire("session_shutdown"); }
	} finally { await t.fire("session_shutdown"); }
});

for (const signal of ["http200", "oauth-refresh", "missing-stop"]) {
	test(`quota QA: ${signal} is not a completed inference receipt`, async () => {
		const now = Date.now(), refusal = { observedAt: now - 1000, retryAt: now + 300_000, reportedUntil: now + 3600_000 };
		const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" },
			config: { showUsage: false, autoContinue: false }, forceRefreshResults: { anthropic: { status: "refreshed" } },
			seedState: { stateVersion: 5, exhaustedUntilByProvider: { anthropic: refusal.retryAt },
				limitRefusalByProvider: { anthropic: refusal }, usageUntrustedUntilByProvider: { anthropic: refusal.retryAt } } });
		try {
			if (signal === "http200") await t.fire("after_provider_response", { status: 200, headers: {} });
			else if (signal === "oauth-refresh") await finishError(t, "anthropic", "claude-opus-4-8", "Your authentication token has been invalidated. Please try signing in again.");
			else await t.fire("message_end", { message: { role: "assistant", provider: "anthropic", model: "claude-opus-4-8", content: [] } });
			await t.command("status");
			assert.deepEqual(t.readState().limitRefusalByProvider?.anthropic, refusal, "only an actual completed inference may clear refusal evidence");
			assert.ok(t.readState().exhaustedUntilByProvider?.anthropic > Date.now());
		} finally { await t.fire("session_shutdown"); }
	});
}
test("quota QA: completed inference clears actual refusal and its backoff", async () => {
	const now = Date.now();
	const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { showUsage: false },
		seedState: { stateVersion: 5, exhaustedUntilByProvider: { anthropic: now + 300_000 },
			limitRefusalByProvider: { anthropic: { observedAt: now - 1000, retryAt: now + 300_000 } } } });
	try {
		await t.fire("message_end", { message: { role: "assistant", provider: "anthropic", model: "claude-opus-4-8", stopReason: "stop", content: [{ type: "text", text: "synthetic inference reply" }] } });
		assert.equal(t.readState().limitRefusalByProvider?.anthropic, undefined);
		assert.equal(t.readState().exhaustedUntilByProvider?.anthropic, undefined);
	} finally { await t.fire("session_shutdown"); }
});

test("quota QA: even a post-refusal allowed probe respects the retry backoff", async () => {
	const now = Date.now();
	const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { showUsage: false },
		seedState: { stateVersion: 5, exhaustedUntilByProvider: { anthropic: now + 300_000 },
			limitRefusalByProvider: { anthropic: { observedAt: now - 1000, retryAt: now + 300_000, reportedUntil: now + 3600_000 } },
			usageByProvider: { anthropic: { provider: "anthropic", family: "anthropic", fetchedAt: now, serviceable: true,
				primary: { usedPercent: 0, resetAt: now + 3600_000 } } } } });
	try {
		await t.command("best");
		assert.match(t.rec.notifies.at(-1)!, /no .*account|no .*route/i);
		assert.deepEqual(t.rec.setModels, []);
	} finally { await t.fire("session_shutdown"); }
});

test("quota QA: a weekly blocked Codex window cannot be hidden by short-window headroom", async () => {
	const now = Date.now();
	const t = setup({ accounts: { "openai-codex": { type: "oauth", access: "synthetic-a", refresh: "r", accountId: "qa" } },
		current: { provider: "openai-codex", id: "gpt-5.5" }, config: { showUsage: false }, seedState: { stateVersion: 5,
			usageByProvider: { "openai-codex": { provider: "openai-codex", family: "codex", fetchedAt: now - 6 * 60_000,
				serviceable: false, primary: { usedPercent: 0, resetAt: now + 18000_000 },
				secondary: { usedPercent: 100, resetAt: now + 4 * 86400_000 } } } } });
	try {
		await t.command("accounts");
		assert.doesNotMatch(t.rec.notifies.at(-1)!, /\bready\b|\beligible\b/i, "stale blocked metadata with a future weekly reset is not a ready receipt");
		assert.match(t.rec.notifies.at(-1)!, /recheck|blocked|estimate/i);
	} finally { await t.fire("session_shutdown"); }
});

test("quota QA: continuation names the actual cause and does not invent a durable handoff", async () => {
	const t = setup({ omitContinueAgent: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	try {
		await finishError(t, "anthropic", "claude-opus-4-8", "model not found");
		await wait(80);
		assert.equal(t.rec.sent.length, 1);
		assert.match(t.rec.sent[0].prompt, /model not found|model unavailable/i);
		assert.doesNotMatch(t.rec.sent[0].prompt, /hit a quota or rate limit|preserved verbatim in this session|record — read it before acting/i);
	} finally { await t.fire("session_shutdown"); }
});

const { readProxyOAuthSidecar, writeProxyOAuthSidecar } = await import("../index.ts");
for (const shadowed of [false, true]) test(`issue 90: actual Anthropic refresh cannot overwrite a concurrent login (shadowed=${shadowed})`, async () => {
	const provider = shadowed ? "anthropic-account-2" : "anthropic";
	const credential = (tag: string) => ({ type: "oauth" as const, access: `synthetic-${tag}-access`,
		refresh: `synthetic-${tag}-refresh`, expires: Date.now() + 86400_000 });
	const original = credential("original"), newer = credential("newer-login");
	const placeholder = childFacingAuthEntryForSlot(provider);
	if (shadowed) assert.equal(typeof placeholder?.key, "string");
	const account = shadowed ? { type: "api_key" as const, key: placeholder?.key as string } : original;
	const t = setup({ accounts: { [provider]: account },
		current: { provider, id: "claude-opus-4-8" }, config: { childProxy: false, autoDiscoverModels: false, showUsage: false, autoContinue: false } });
	const { AuthStorage } = await import(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js", import.meta.url).href);
	const first = AuthStorage.create(AUTH), second = AuthStorage.create(AUTH);
	t.ctx.modelRegistry.authStorage = first;
	if (shadowed) writeProxyOAuthSidecar({ [provider]: original });
	let entered!: () => void, release!: () => void;
	const started = new Promise<void>(resolve => { entered = resolve; });
	const gate = new Promise<void>(resolve => { release = resolve; });
	const originalFetch = globalThis.fetch;
	let usages = 0, exchanges = 0;
	globalThis.fetch = (async (input: any) => {
		const url = String(input);
		if (url.endsWith("/v1/oauth/token")) {
			exchanges++; entered(); await gate;
			return new Response(JSON.stringify({ access_token: "synthetic-refreshed-original-access",
				refresh_token: "synthetic-refreshed-original-refresh", expires_in: 86400 }), { status: 200 });
		}
		assert.equal(url, "https://api.anthropic.com/api/oauth/usage", "no external endpoint may run in this fixture");
		if (++usages === 1) return new Response("synthetic unauthorized", { status: 401 });
		return new Response(JSON.stringify({ five_hour: { utilization: 25, resets_at: new Date(Date.now() + 3600_000).toISOString() } }), { status: 200 });
	}) as typeof fetch;
	let pending: Promise<any> | undefined, writer: Promise<any> | undefined;
	try {
		pending = t.command("accounts refresh");
		await Promise.race([started, wait(3000).then(() => { throw new Error("synthetic refresh did not start"); })]);
		writer = second.modify(provider, () => {
			if (shadowed) { writeProxyOAuthSidecar({ [provider]: newer }); return undefined; }
			return newer;
		});
		for (let i = 0; i < 30; i++) await new Promise<void>(resolve => setImmediate(resolve));
		release(); await Promise.all([pending, writer]);
		assert.equal(exchanges, 1);
		assert.deepEqual(shadowed ? readProxyOAuthSidecar()[provider] : await second.read(provider), newer,
			"the production forced refresh must not overwrite a newer login with its captured credential");
		if (shadowed) assert.deepEqual(JSON.parse(readFileSync(AUTH, "utf8"))[provider], placeholder,
			"parent-only refreshed credentials must never replace the child's placeholder");
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(t.rec.continueCalls.length, 0);
	} finally {
		release(); await Promise.allSettled([pending, writer].filter(Boolean) as Promise<any>[]);
		globalThis.fetch = originalFetch; await t.fire("session_shutdown"); writeProxyOAuthSidecar({});
	}
});

for (const provider of ["anthropic", "openai-codex-account-2"]) for (const storageMode of ["no-transaction", "lock-failure"]) {
	test(`issue 90: ${provider} never refreshes or blind-writes with ${storageMode}`, async () => {
		const original = { type: "oauth" as const, access: "synthetic-current-access", refresh: "synthetic-current-refresh",
			expires: Date.now() + 86400_000, accountId: "synthetic-workspace" };
		const t = setup({ accounts: { [provider]: original }, current: { provider, id: provider === "anthropic" ? "claude-opus-4-8" : "gpt-5.5" },
			config: { childProxy: false, autoDiscoverModels: false, autoContinue: false, showUsage: false } });
		let writes = 0, unexpectedExchanges = 0;
		t.ctx.modelRegistry.authStorage = { read: async () => original, reload() {}, set() { writes++; },
			...(storageMode === "lock-failure" ? { modify: async () => { throw new Error("synthetic storage lock unavailable"); } } : {}) };
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (url: any) => {
			if (String(url).includes("/oauth/usage") || String(url).includes("/wham/usage")) return new Response("synthetic unauthorized", { status: 401 });
			unexpectedExchanges++; throw new Error("OAuth exchange must not start without a held transaction");
		}) as typeof fetch;
		try {
			await t.command("accounts refresh");
			assert.equal(unexpectedExchanges, 0);
			assert.equal(writes, 0);
			assert.deepEqual(JSON.parse(readFileSync(AUTH, "utf8"))[provider], original);
		} finally { globalThis.fetch = originalFetch; await t.fire("session_shutdown"); }
	});
}

test("quota QA: an unknown route is eligible, not claimed ready", async () => {
	const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { showUsage: false } });
	try {
		await t.command("accounts");
		assert.doesNotMatch(t.rec.notifies.at(-1)!, /\bready\b/i);
		assert.match(t.rec.notifies.at(-1)!, /unverified|unknown/i);
	} finally { await t.fire("session_shutdown"); }
});

const { builtinProviders: nativeProviders } = await import("@earendil-works/pi-ai/providers/all");
const { supportsOpenAIChatGPT } = await import("../openai-chatgpt.ts");
const hasNewOpenAI = nativeProviders().some(provider => supportsOpenAIChatGPT(provider));
const directOpenAI = (tag: string) => ({ type: "oauth" as const, access: `direct-${tag}`, refresh: `direct-refresh-${tag}`,
	expires: 4102444800000, clientId: `issued-${tag}`, scopes: ["openid", "chatgpt.tokens.use.direct"] });

test("issue92: the running host gates new login without relabeling Codex", async () => {
	const t = setup({ accounts: {}, config: { childProxy: false } });
	try {
		await t.command("add openai");
		assert.equal(t.providerConfigs.has("openai-account-2"), hasNewOpenAI);
		assert.equal(t.providerConfigs.has("openai-codex-account-2"), true);
		assert.match(t.rec.notifies.at(-1)!, hasNewOpenAI ? /select openai-account-2/ : /lacks native new OpenAI/);
	} finally { await t.fire("session_shutdown"); }
});

test("issue92: subscription aliases discover with other providers disabled and preserve legacy identity", { skip: !hasNewOpenAI }, async () => {
	const shared = { ...directOpenAI("one"), accountId: "same-real-workspace" };
	const t = setup({ accounts: { openai: shared, "openai-account-2": directOpenAI("two"),
		"openai-codex": { ...shared, clientId: undefined, scopes: undefined } } as Account,
		current: { provider: "openai", id: "gpt-6.1-sol" }, config: { includeOtherProviders: false, childProxy: false, onlyActive: true } });
	try {
		await t.command("status");
		assert.match(t.rec.notifies.at(-1)!, /openai-account-2/);
		assert.match(t.rec.notifies.at(-1)!, /openai-codex/);
		assert.equal(t.providerConfigs.get("openai-account-2").auth.oauth.isSubscription, true);
		assert.equal(t.providerConfigs.get("openai-account-2").api, undefined, "native Provider, not legacy config");
		await t.command("switch openai-account-2/gpt-6.1-sol");
		assert.equal(t.rec.setModels.at(-1), "openai-account-2/gpt-6.1-sol");
		assert.equal(t.providerConfigs.get("openai-account-2").auth.oauth.isSubscription, true);
	} finally { await t.fire("session_shutdown"); }
});

test("issue92: new OAuth failover preserves model pin, effort and exclusions without quota fiction", { skip: !hasNewOpenAI }, async () => {
	const t = setup({ accounts: { "openai-account-2": directOpenAI("two"), "openai-account-3": directOpenAI("three"), "openai-account-4": directOpenAI("four") } as Account,
		current: { provider: "openai-account-2", id: "gpt-6.1-sol" }, thinkingLevel: "max",
		config: { childProxy: false, includeOtherProviders: false, showUsage: true, pinnedModels: { openai: "gpt-6.1-sol" }, excludedProviders: ["openai-account-4"] } });
	const originalFetch = globalThis.fetch; let probes = 0;
	globalThis.fetch = (async () => { probes++; throw new Error("New OAuth has no verified quota endpoint"); }) as typeof fetch;
	try {
		await t.command("accounts refresh");
		assert.equal(probes, 0);
		assert.match(t.rec.notifies.at(-1)!, /unknown|unverified/i);
		await finishError(t, "openai-account-2", "gpt-6.1-sol", "usage_limit_reached");
		assert.equal(t.rec.setModels.at(-1), "openai-account-3/gpt-6.1-sol");
		assert.equal(t.thinkingLevel(), "max");
		assert.equal(probes, 0);
	} finally { globalThis.fetch = originalFetch; await t.fire("session_shutdown"); }
});

for (const consent of [false, true]) test(`issue92: new subscription does not cross into a paid OpenAI key without explicit fallback (consent=${consent})`, { skip: !hasNewOpenAI }, async () => {
	const t = setup({ accounts: { "openai-account-2": directOpenAI("two"), "openai-account-3": { type: "api_key", key: "not-a-subscription" }, openai: { type: "api_key", key: "paid-key" } } as Account,
		current: { provider: "openai-account-2", id: "gpt-6.1-sol" },
		hostModelsByProvider: { openai: ["gpt-6.1-sol"] },
		config: { childProxy: false, includeOtherProviders: true, autoContinue: false, fallbacks: consent ? ["openai/gpt-6.1-sol"] : [] } });
	try {
		await finishError(t, "openai-account-2", "gpt-6.1-sol", "usage_limit_reached");
		assert.deepEqual(t.rec.setModels, consent ? ["openai/gpt-6.1-sol"] : []);
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8")).openai.key, "paid-key");
	} finally { await t.fire("session_shutdown"); }
});

for (const shadowed of [false, true]) test(`issue92: native refresh persists the issued client/scopes under the guarded lease (shadowed=${shadowed})`, { skip: !hasNewOpenAI }, async () => {
	const provider = "openai-account-2", original = directOpenAI("two");
	writeProxyOAuthSidecar(shadowed ? { [provider]: original } : {});
	const placeholder = childFacingAuthEntryForSlot(provider)!;
	const t = setup({ accounts: { [provider]: shadowed ? placeholder : original } as Account,
		current: { provider, id: "gpt-6.1-sol" }, hostAuthStorage: "pi-0.84",
		config: { childProxy: false, autoContinue: false } });
	const oldFetch = globalThis.fetch; let exchanges = 0;
	globalThis.fetch = (async (url: any, init: any) => {
		assert.equal(String(url), "https://auth.openai.com/api/accounts/oauth/token");
		exchanges++;
		assert.equal(init.body.get("client_id"), original.clientId);
		assert.equal(init.body.get("refresh_token"), original.refresh);
		assert.equal(init.body.get("resource"), "https://api.openai.com/v1");
		assert.ok(init.signal instanceof AbortSignal);
		return new Response(JSON.stringify({ access_token: "rotated-direct", refresh_token: "rotated-direct-refresh", scope: original.scopes.join(" "), expires_in: 3600 }));
	}) as typeof fetch;
	try {
		await finishError(t, provider, "gpt-6.1-sol", "401 authentication token has been invalidated");
		assert.equal(exchanges, 1);
		const stored = shadowed ? readProxyOAuthSidecar()[provider] : JSON.parse(readFileSync(AUTH, "utf8"))[provider];
		assert.equal(stored.access, "rotated-direct");
		assert.equal(stored.clientId, original.clientId);
		assert.deepEqual(stored.scopes, original.scopes);
		if (shadowed) assert.deepEqual(JSON.parse(readFileSync(AUTH, "utf8"))[provider], placeholder);
	} finally { globalThis.fetch = oldFetch; await t.fire("session_shutdown"); writeProxyOAuthSidecar({}); }
});
