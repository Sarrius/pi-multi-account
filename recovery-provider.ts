import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createPayloadStream, PAYLOAD_ADMISSION, OWNED_PAYLOAD_STREAM } from "./provider-payload-stream.ts";

export interface RecoveryProviderCoverage {
	apis: Set<string>;
	streamSimple: unknown;
	native: boolean;
}
export function hasRecoveryAdmission(registry: any, model: any, coverage: Map<string, RecoveryProviderCoverage>): boolean {
	const proof = coverage.get(model?.provider);
	if (!proof?.apis.has(model?.api) || typeof proof.streamSimple !== "function") return false;
	const extension = registry?.getRegisteredProviderConfig?.(model.provider);
	if (extension?.streamSimple && extension.api === model.api) return extension.streamSimple === proof.streamSimple;
	return proof.native && registry?.getRegisteredNativeProvider?.(model.provider)?.streamSimple === proof.streamSimple;
}

/** Per-extension registration facade, not a global provider/API monkey patch.
 * Legacy shaping streams consume the symbol AFTER their own transformation;
 * native object providers also get their public final onPayload boundary.
 */
export function recoveryProviderAPI(pi: ExtensionAPI,
	bind: (model: any, options: any) => (((payload: unknown, actualModel: any) => void) & { outputRoom?: number; ordinary?: boolean }) | undefined,
	registered: Map<string, RecoveryProviderCoverage>,
	nativeSummary?: (model: any, options: any, context: any) => {
		fetch: typeof globalThis.fetch; check: (error: unknown, message?: any) => number | undefined;
		onResponse?: (info: { status: number }) => void;
		readonly retryAt?: number; note?: (until: number, error: string) => string;
		terminalQuotaError?: (message: any) => string;
	} | undefined): ExtensionAPI {
	const defaultStream = createPayloadStream(payload => payload);
	const prior = new Map<string, any>();
	const priorApi = new Map<string, string>();
	const wrapOptions = (requestModel: any, options: any = {}, direct: boolean) => {
		// Bind before awaiting caller hooks: switching models must not silently
		// disarm a check on an already-built request. Do not reuse server deltas
		// from a different view, or alter unrelated clients of the registry.
		const admit = bind(requestModel, options);
		if (!admit && !(direct && options[PAYLOAD_ADMISSION])) return options;
		const check = async (payload: unknown, model: any) => {
			await options[PAYLOAD_ADMISSION]?.(payload, model);
			admit?.(payload, model ?? requestModel);
		};
		const requested = options.maxTokens ?? requestModel.maxTokens;
		const cap = admit?.outputRoom;
		return { ...options, ...(!admit?.ordinary && { disableContinuation: true }), [PAYLOAD_ADMISSION]: check,
			...(cap && requested > cap ? { maxTokens: cap } : {}),
			...(direct ? { onPayload: async (payload: unknown, model: any) => {
				const proposed = await options.onPayload?.(payload, model);
				const final = proposed === undefined ? payload : proposed;
				await check(final, model);
				return final;
			} } : {}),
		};
	};
	// Check the native error before Pi's lazy stream publishes it. The SDK
	// consumes events as well as result(); both must see the same veto. Never
	// refetch or change an accepted message, or wrap an unrelated client.
	const invoke = (start: (options: any) => any, model: any, context: any, opts: any, direct: boolean) => {
		const options = wrapOptions(model, opts, direct);
		const guard = !options[PAYLOAD_ADMISSION] && nativeSummary?.(model, options, context);
		if (!guard) return start(options);
		const inner = start({ ...options, fetch: guard.fetch, ...(guard.onResponse && { onResponse: guard.onResponse }) });
		const checked = (message: any) => {
			const status = guard.check(message?.errorMessage, message);
			if (status !== 429 || message?.role !== "assistant" ||
				message.provider !== model.provider || message.model !== model.id || message.api !== model.api ||
				message.stopReason !== "error" || !Array.isArray(message.content) || message.content.length ||
				typeof message.errorMessage !== "string") return message;
			const reason = guard.terminalQuotaError?.(message) ?? message.errorMessage;
			const errorMessage = guard.note && guard.retryAt !== undefined ? guard.note(guard.retryAt, reason) : reason;
			return errorMessage === message.errorMessage ? message : { ...message, errorMessage };
		};
		return {
			async *[Symbol.asyncIterator]() {
				for await (const event of inner) {
					if (event.type === "error" && event.reason !== "aborted") {
						const error = checked(event.error);
						yield error === event.error ? event : { ...event, error };
					} else yield event;
				}
			},
			async result() {
				const message = await inner.result();
				return message.stopReason === "error" ? checked(message) : message;
			},
		};
	};
	return new Proxy(pi, { get(target, property, receiver) {
		if (property !== "registerProvider") return Reflect.get(target, property, receiver);
		return (id: any, config?: any) => {
			if (typeof id === "object" && id !== null) {
				const provider = id, wrapped = { ...provider };
				for (const method of ["stream", "streamSimple"] as const) if (typeof provider[method] === "function")
					wrapped[method] = (model: any, context: any, options: any) => invoke(o => provider[method](model, context, o), model, context, options, true);
				if (typeof wrapped.streamSimple === "function") Object.assign(wrapped.streamSimple, { [OWNED_PAYLOAD_STREAM]: true });
				prior.set(provider.id, wrapped.streamSimple);
				const api = provider.getModels?.().find((model: any) => !model.type || model.type === "chat")?.api;
				if (api) priorApi.set(provider.id, api);
				const result = (target.registerProvider as any)(wrapped);
				registered.set(provider.id, { apis: new Set((provider.getModels?.() ?? []).filter((model: any) => !model.type || model.type === "chat").map((model: any) => String(model.api))), streamSimple: wrapped.streamSimple, native: true });
				return result;
			}
			const api = config?.api ?? priorApi.get(id);
			if (!api) return target.registerProvider(id, config); // Do not invent an API for an unmanaged/catalog-only provider.
			const stream = config?.streamSimple ?? prior.get(id) ?? defaultStream;
			if (stream[OWNED_PAYLOAD_STREAM] !== true) {
				// A custom adapter need not consume our post-shaping admission symbol.
				// Preserve it, but never mistake registration for demonstrated coverage.
				const result = target.registerProvider(id, { ...config, api, streamSimple: stream });
				prior.set(id, stream); priorApi.set(id, api); registered.delete(id);
				return result;
			}
			const streamSimple = Object.assign((model: any, context: any, options: any) => invoke(o => stream(model, context, o), model, context, options, false), { [OWNED_PAYLOAD_STREAM]: true });
			const result = target.registerProvider(id, { ...config, api, streamSimple });
			prior.set(id, stream); priorApi.set(id, api);
			registered.set(id, { apis: new Set([api]), streamSimple, native: false });
			return result;
		};
	} });
}
