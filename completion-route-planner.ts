import { proxyFamilyFor } from "./slot-proxy.ts";
import { comparePriority } from "./provider-priority.ts";

export interface RouteModelRef {
	provider: string;
	id: string;
}

export interface RouteAttemptFact {
	operationId: string;
	purpose: string;
	attempt: number;
	model: RouteModelRef;
	dispatched: boolean;
	stopReason: string;
	errorMessage?: string;
	response?: {
		status: number;
		retryAfterMs?: number;
	};
}

export interface RouteRequestFact {
	operationId: string;
	purpose: string;
	attempt: number;
	maxAttempts: number;
	deadlineAt: number;
	sessionModel?: RouteModelRef;
	preferredModels: readonly RouteModelRef[];
	attempts: readonly RouteAttemptFact[];
	previous?: RouteAttemptFact;
}

export type RouteDecision =
	| { action: "route"; model: RouteModelRef; delayMs?: number }
	| { action: "stop"; reason?: string };

export interface RouteFailurePatterns {
	ignore: readonly string[];
	auth: readonly string[];
	limit: readonly string[];
	transient: readonly string[];
	model: readonly string[];
	contextOverflow: readonly string[];
}

export type RouteFailureKind =
	| "success"
	| "aborted"
	| "route_unavailable"
	| "context_overflow"
	| "auth"
	| "limit"
	| "model"
	| "cursor_stall"
	| "transient"
	| "unhandled";

export interface ScoredRouteCandidate<T> {
	model: T;
	remaining: number;
	rotIndex: number;
	rank: number;
	lastRefusalAt: number;
	predictedBusy: boolean;
	confirmed: boolean;
	group: string;
	sameFamily: boolean;
	sameModel: boolean;
	provider: string;
}

export interface RankAutomaticRouteOptions {
	preferLatestModel: boolean;
	preferSameIdentity: boolean;
	providerPriority: readonly string[];
	availableNowOnly: boolean;
	lastLeftProvider?: string;
	lastLeftAt?: number;
	antiPingPongMs: number;
	now: number;
}

function matches(text: string, patterns: readonly string[]): boolean {
	const lower = text.toLowerCase();
	return patterns.some((pattern) => {
		if (!pattern || !lower.includes(pattern.toLowerCase())) return false;
		// A bare status pattern is not a substring of a token count, request id or decimal.
		return !/^[45]\d{2}$/.test(pattern) || new RegExp(`(?<![a-z0-9.])${pattern}(?![a-z0-9]|\\.\\d)`).test(lower);
	});
}

function sameRoute(left: RouteModelRef, right: RouteModelRef): boolean {
	return left.provider === right.provider && left.id === right.id;
}

function routeKey(route: RouteModelRef): string {
	return `${route.provider}/${route.id}`;
}

function isCursorStall(provider: string, text: string): boolean {
	if (!provider.startsWith("cursor")) return false;
	const lower = text.toLowerCase();
	return (
		(lower.includes("cursor run stalled") && lower.includes("timed out")) ||
		(lower.includes("produced no output") && lower.includes("timed out"))
	);
}

/** Keep only the HTTP envelope, never codes, CSS or user data from an HTML response. */
export function htmlErrorSummary(text: string, status?: number): string | undefined {
	const page = /^\s*(?:(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?([45]\d\d)\b[^<\n]{0,80}\s*)?<(?:!doctype\s+html|html)\b/i.exec(text);
	if (!page) return undefined;
	const code = page[1] ?? status;
	return code ? `HTTP ${code} (HTML error page)` : "Provider returned an HTML error page";
}

/** The local HTTP proxy may follow a failed WebSocket upgrade. Its 404 is
 * definitive, even when Pi adds the earlier transport diagnostic. */
export function isUnknownProxySlot(provider: string, text: string): boolean {
	return !!proxyFamilyFor(provider) && /^(?:404[: ]+)?unknown slot(?:\r?\nWebSocket error)?$/i.test(text.trim());
}

export function classifyRouteAttempt(
	attempt: RouteAttemptFact,
	patterns: RouteFailurePatterns,
): RouteFailureKind {
	if (attempt.stopReason === "route_unavailable") return "route_unavailable";
	if (attempt.stopReason === "aborted") return "aborted";
	if (attempt.stopReason !== "error") return "success";
	const raw = attempt.errorMessage?.trim() ?? "";
	const text = htmlErrorSummary(raw, attempt.response?.status) ?? raw;
	if (isUnknownProxySlot(attempt.model.provider, text)) return "unhandled";
	if (matches(text, patterns.contextOverflow)) return "context_overflow";
	if (matches(text, patterns.ignore) || /this content was flagged for possible cybersecurity risk/i.test(text)) return "unhandled";
	// An observed server failure does not say anything about the account's grants or quota.
	if (attempt.response && attempt.response.status >= 500 && attempt.response.status < 600) return "transient";
	if (attempt.response?.status === 401 || matches(text, patterns.auth)) return "auth";
	if (
		// Some adapters omit onResponse for a rejected request and supply only
		// the final HTTP error. Do not infer a limit from arbitrary body text.
		(!attempt.response && /^(?:Error:\s*)?(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?402\b/i.test(text)) ||
		attempt.response?.status === 402 ||
		attempt.response?.status === 403 ||
		attempt.response?.status === 429 ||
		matches(text, patterns.limit)
	) {
		return "limit";
	}
	if (matches(text, patterns.model)) return "model";
	if (isCursorStall(attempt.model.provider, text)) return "cursor_stall";
	if (matches(text, patterns.transient)) return "transient";
	return "unhandled";
}

export function selectOperationRoute(options: {
	request: RouteRequestFact;
	orderedCandidates: readonly RouteModelRef[];
	patterns: RouteFailurePatterns;
	maxSameRouteTransientRetries: number;
	transientRetryDelayMs: number;
}): RouteDecision {
	const { request } = options;
	const ordered = [...request.preferredModels, ...(request.sessionModel ? [request.sessionModel] : []), ...options.orderedCandidates];
	const candidates = ordered.filter(
		(candidate, index) => ordered.findIndex((other) => sameRoute(candidate, other)) === index,
	);
	const unavailable = new Set(
		request.attempts
			.filter((attempt) => attempt.stopReason === "route_unavailable")
			.map((attempt) => routeKey(attempt.model)),
	);

	if (!request.previous) {
		const initial = candidates.find((candidate) => !unavailable.has(routeKey(candidate)));
		return initial
			? { action: "route", model: initial }
			: { action: "stop", reason: "No completion route is available" };
	}

	const failureKind = classifyRouteAttempt(request.previous, options.patterns);
	if (failureKind === "success") {
		return { action: "stop", reason: "Completion already succeeded" };
	}
	if (failureKind === "aborted") {
		return { action: "stop", reason: "Completion was cancelled" };
	}
	if (failureKind === "context_overflow" || failureKind === "unhandled") {
		return {
			action: "stop",
			reason: `Completion failure is not provider-route evidence (${failureKind})`,
		};
	}

	if (failureKind === "transient" || failureKind === "cursor_stall") {
		const sameRouteTransientFailures = request.attempts.filter(
			(attempt) =>
				sameRoute(attempt.model, request.previous!.model) &&
				["transient", "cursor_stall"].includes(classifyRouteAttempt(attempt, options.patterns)),
		).length;
		if (sameRouteTransientFailures <= options.maxSameRouteTransientRetries) {
			return {
				action: "route",
				model: request.previous.model,
				delayMs: request.previous.response?.retryAfterMs ?? options.transientRetryDelayMs,
			};
		}
	}

	const attempted = new Set(request.attempts.map((attempt) => routeKey(attempt.model)));
	const fallback = candidates.find((candidate) => !attempted.has(routeKey(candidate)));
	return fallback
		? { action: "route", model: fallback }
		: { action: "stop", reason: `No healthy fallback after ${failureKind}` };
}

export function rankAutomaticRouteCandidates<T>(
	scored: readonly ScoredRouteCandidate<T>[],
	options: RankAutomaticRouteOptions,
): T[] {
	const byRankThenRotation = (left: ScoredRouteCandidate<T>, right: ScoredRouteCandidate<T>) =>
		(options.preferLatestModel ? left.rank - right.rank : 0) || left.rotIndex - right.rotIndex;
	const byPolicy = (left: ScoredRouteCandidate<T>, right: ScoredRouteCandidate<T>) =>
		(options.preferSameIdentity
			? Number(right.sameModel) - Number(left.sameModel) || Number(right.sameFamily) - Number(left.sameFamily)
			: 0) ||
		Number(right.confirmed) - Number(left.confirmed) ||
		Number(left.predictedBusy) - Number(right.predictedBusy) ||
		comparePriority(left.group, right.group, options.providerPriority) ||
		left.lastRefusalAt - right.lastRefusalAt ||
		byRankThenRotation(left, right);

	let available = scored.filter((candidate) => candidate.remaining === 0).sort(byPolicy);
	if (
		options.lastLeftProvider &&
		options.lastLeftAt !== undefined &&
		options.now - options.lastLeftAt < options.antiPingPongMs &&
		available.length > 1
	) {
		const alternatives = available.filter((candidate) => candidate.provider !== options.lastLeftProvider);
		if (alternatives.length > 0) available = alternatives;
	}
	if (available.length > 0) return available.map((candidate) => candidate.model);
	if (options.availableNowOnly) return [];
	return [...scored]
		.sort((left, right) => left.remaining - right.remaining || byPolicy(left, right))
		.map((candidate) => candidate.model);
}
