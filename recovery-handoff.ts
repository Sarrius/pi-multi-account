import { projectedSystem } from "./recovery-session.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { RECOVERY_DETAIL, RECOVERY_VIEW } from "./recovery-archive.ts";
import { recoveryProjectionKey } from "./recovery-guard.ts";
import { RECOVERY_TOOL_NAMES } from "./recovery-tools.ts";
import { destinationBudget, fitsDestination, fitsProtectedPrefix, journalPrefix, measureCodexInput, planDestination,
	type CodexMeasurement, type CodexMeter } from "./recovery-window.ts";

export const recoveryRouteKey = (model: any) => JSON.stringify([model?.provider, model?.id, model?.api, model?.contextWindow, model?.maxTokens,
	model?.maxInputTokens, model?.inputLimits?.maxRequestBytes]);
const journal = (ctx: any): any[] => ctx.sessionManager.buildSessionProjection().entries.flatMap((entry: any) => entry.messages);
const projection = (ctx: any) => journal(ctx).filter(message => message.role !== "system");
const transcript = (system: any[]) => system.length ? JSON.stringify(system) : undefined;
function visibleMessages(messages: any[]) {
	// A retained switch nudge must not compete with newer owner input.
	let latestOwner = messages.length - 1;
	while (latestOwner >= 0 && messages[latestOwner].role !== "user") latestOwner--;
	return messages.filter((m, i) => i >= latestOwner || m.role !== "custom" || m.customType !== "multi-account:handoff");
}

/** A handoff owns only a model-facing view. The session manager remains the
 * one source of truth, including when moving back to a larger window. */
export function createDestinationHandoff(pi: ExtensionAPI,
	available: (ctx: any, model: any) => boolean, epoch: () => number, beforeSend?: (ctx: any, model: any, fits: boolean) => void) {
	type Request = { epoch: number; key: string; outputRoom: number; meter?: CodexMeter };
	type Owner = { run: AbortSignal; file?: string };
	let measured: (Owner & { epoch: number; route: string; input: CodexMeasurement }) | undefined;
	type View = { ctx: any; route: string; request?: Request };
	let target: View | undefined;
	// A checked handoff is finite. Later Codex calls get a separate, signal-
	// bound budget check, not another switch, transcript or retry owner.
	let ordinary: (View & Owner) | undefined;
	let boundarySession: string | undefined;
	const checkpoint = (ctx: any) => { measured = ordinary = undefined; boundarySession = ctx.sessionManager?.getSessionId?.(); };
	const watch = (ctx: any) => !target && !!boundarySession && !!ctx?.signal && !ctx.signal.aborted &&
		ctx.model?.api === "openai-codex-responses" && ctx.sessionManager?.getSessionId?.() === boundarySession && available(ctx, ctx.model);
	const active = (ctx: any) => !!target && recoveryRouteKey(ctx?.model) === target.route && available(ctx, ctx.model);
	const settings = (ctx: any, model = ctx.model) => {
		const compaction = (pi as any).getSettings?.()?.compaction;
		const override = compaction?.modelOverrides?.[`${model.provider}/${model.id}`];
		const activeTools = new Set(pi.getActiveTools?.() ?? []);
		const tools = (pi.getAllTools?.() ?? []).filter(tool => activeTools.has(tool.name))
			.map(({ name, description, parameters }) => ({ name, description, parameters }));
		return { protectedText: JSON.stringify({ prompt: ctx.getSystemPrompt?.() ?? "", tools }),
			reserveTokens: override?.reserveTokens ?? compaction?.reserveTokens,
			keepRecentTokens: override?.keepRecentTokens ?? compaction?.keepRecentTokens };
	};
	const activateTools = () => {
		const current = pi.getActiveTools?.() ?? [];
		if (!RECOVERY_TOOL_NAMES.every(name => current.includes(name)))
			pi.setActiveTools?.([...new Set([...current, ...RECOVERY_TOOL_NAMES])]);
	};
	const preview = (ctx: any, model: any) => {
		try { return planDestination(projection(ctx), ctx.sessionManager, model, settings(ctx, model)).kind; }
		catch { return "blocked"; } // Never break activation or fall through to a spent summarizer.
	};
	const begin = (ctx: any, model: any) => {
		measured = ordinary = target = undefined;
		if (!available(ctx, model)) return;
		try { destinationBudget(model); } catch { return; }
		checkpoint(ctx);
		target = { ctx, route: recoveryRouteKey(model) };
	};
	// A preflight is read-only. Only project() can bind a request to the final
	// post-transform transcript and current owner; this preview never grants admission.
	const assess = (messages: any[], ctx: any, phase: "budget" | "request") => {
		// Pi can project a forced before_agent_start prompt AFTER this hook.
		// Preserve both estimates; neither one may erase the other.
		const system = messages.filter(m => m.role === "system");
		const visible = visibleMessages(messages);
		const prefix = settings(ctx);
		const input = measured && measured.run === ctx.signal && measured.epoch === epoch() &&
			measured.file === ctx.sessionManager.getSessionFile?.() && measured.route === recoveryRouteKey(ctx.model)
			? measured.input : undefined;
		// A vote must not consume or substitute the post-hook prefix used by
		// project() and bind(). In particular, never replay context handlers.
		const previous = phase === "request" ? input : input?.journal && { ...input, projection: input.journal };
		const meter: CodexMeter | undefined = !target ? { sample: {}, previous } : undefined;
		const transcriptText = transcript(system);
		const preview = (foldedTranscriptText?: string) => planDestination(visible, ctx.sessionManager, ctx.model, {
			...prefix, transcriptText, foldedTranscriptText,
		}, meter);
		let plan = preview();
		const folded = plan.kind !== "full" && system.length > 1 &&
			(ctx.model.api === "openai-codex-responses" || ctx.model.api === "openai-responses");
		if (folded) {
			// A checkpoint followed by a loadout refresh can count replaced
			// sections and tools twice. Let the adapter build the actual body
			// with a conservative output cap. Never rewrite messages or waive
			// bind()'s final check if it really does transmit both versions.
			const current = projectedSystem(system);
			if (!current) return;
			plan = preview(transcript([current]));
		}
		if (plan.kind !== "full") return;
		if (phase === "request" && meter) {
			try {
				const raw = visibleMessages(journal(ctx));
				meter.sample.journal = journalPrefix(raw, ctx.model, {
					...prefix, transcriptText: transcript(raw.filter(m => m.role === "system")),
				});
			} catch { /* No journal hint. The independent final guard still runs. */ }
		}
		const outputRoom = folded ? destinationBudget(ctx.model, prefix.reserveTokens).output : plan.outputRoom;
		return { messages: plan.messages, outputRoom, meter };
	};
	return {
		settings, activateTools, begin, active, checkpoint,
		requiresCut(ctx: any, model: any) {
			if (target ? !active(ctx) || recoveryRouteKey(model) !== target.route :
				!watch(ctx) || recoveryRouteKey(model) !== recoveryRouteKey(ctx.model)) return false;
			if (assess(journal(ctx), ctx, "budget")) return false;
			// Only an actually oversized projection promotes this to a pending cut.
			if (!target) begin(ctx, model);
			return true;
		},
		managed: (ctx: any) => !!ctx?.model && available(ctx, ctx.model),
		pending: () => !!target,
		reset() { boundarySession = undefined; measured = ordinary = target = undefined; },
		supports(ctx: any, model: any) {
			return available(ctx, model) && fitsProtectedPrefix(model, settings(ctx, model));
		},
		restore(ctx: any) {
			boundarySession = undefined;
			measured = ordinary = target = undefined;
			if (!available(ctx, ctx.model)) return;
			const last = projection(ctx).reverse().find((m: any) => m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted");
			const branch = ctx.sessionManager.getBranch();
			const cut = branch.findLastIndex((e: any) => e.type === "compaction");
			if (cut >= 0) checkpoint(ctx);
			// A retain-none cut may leave no assistant from which to infer a
			// change of window on resume. Re-admit the first request regardless.
			const hadView = !!branch[cut]?.details?.[RECOVERY_DETAIL] || branch.slice(cut + 1)
				.some((e: any) => e.type === "custom" && e.customType === RECOVERY_VIEW);
			if (hadView || (last && (last.provider !== ctx.model.provider || last.model !== ctx.model.id || last.api !== ctx.model.api)))
				begin(ctx, ctx.model);
		},
		// The threshold can be based on source-model usage before the pending
		// user message even exists. A real overflow or explicit /compact must
		// never be suppressed by this estimate.
		canDeferThreshold(ctx: any) {
			if (!active(ctx)) return false;
			const plan = preview(ctx, ctx.model);
			return plan === "full";
		},
		project(messages: any[], ctx: any) {
			ordinary = undefined;
			if (watch(ctx)) {
				const plan = assess(messages, ctx, "request");
				if (plan) {
					// Leave usage and the adapter's own (possibly lower) cap alone.
					ordinary = { ctx, run: ctx.signal, file: ctx.sessionManager.getSessionFile?.(), route: recoveryRouteKey(ctx.model), request: {
						epoch: epoch(), key: recoveryProjectionKey(ctx.sessionManager), outputRoom: plan.outputRoom, meter: plan.meter,
					} };
				} else begin(ctx, ctx.model); // Stock or a later transform: no permission to send.
				return;
			}
			if (!target || !active(ctx)) return;
			target.request = undefined;
			const key = recoveryProjectionKey(ctx.sessionManager);
			const plan = assess(messages, ctx, "request");
			if (!plan) return;
			const { outputRoom } = plan;
			target.request = { epoch: epoch(), key, outputRoom };
			return { messages: plan.messages };
		},
		settle(message: any) {
			if (message?.role === "assistant") {
				const last = ordinary;
				ordinary = measured = undefined;
				if (last?.request?.meter && !last.run.aborted && last.run === last.ctx.signal && last.request.epoch === epoch() &&
					last.file === last.ctx.sessionManager.getSessionFile?.() && last.ctx.sessionManager.getSessionId() === boundarySession &&
					last.route === recoveryRouteKey(last.ctx.model) && message.provider === last.ctx.model.provider &&
					message.model === last.ctx.model.id && message.api === last.ctx.model.api &&
					(message.stopReason === "toolUse" || message.stopReason === "stop")) {
					const input = measureCodexInput(last.request.meter.sample, message.usage);
					if (input) measured = { run: last.run, file: last.file, epoch: last.request.epoch, route: last.route, input };
				}
			}
			if (target && message?.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted" &&
				message.provider === target.ctx.model?.provider && message.model === target.ctx.model?.id)
				target = undefined;
		},
		bind(model: any, options: any) {
			const owner = target ?? ordinary;
			if (!owner || options.sessionId !== owner.ctx.sessionManager.getSessionId()) return;
			const live = owner === ordinary ? ordinary : undefined;
			if (live && (options.signal !== live.run || live.run.aborted)) return;
			const { ctx, request } = owner;
			const admit = (payload: unknown, actual: any) => {
				options.signal?.throwIfAborted();
				const current = live ? ordinary === live && live.run === ctx.signal && watch(ctx) : owner === target && active(ctx);
				if (!current || owner.request !== request || owner.route !== recoveryRouteKey(model) || owner.route !== recoveryRouteKey(actual) ||
					(request && (request.epoch !== epoch() || request.key !== recoveryProjectionKey(ctx.sessionManager))))
					throw new Error("multi-account destination changed before dispatch; original history retained");
				const meter = request?.meter;
				if (meter) meter.sample.wire = undefined;
				const probe = meter && { ...meter, sample: { ...meter.sample } };
				const fits = !!request && fitsDestination(payload, actual, settings(ctx).reserveTokens, probe);
				// A terminal run veto must win before Pi turns a size error into a
				// new post-run compaction, when the original signal is already gone.
				beforeSend?.(ctx, actual, fits);
				if (!fits) {
					// Pi owns the one native compact-and-retry. Never queue another task.
					const reason = request ? "final payload exceeds destination budget" : "no admissible projection";
					throw new Error("maximum context length exceeded: multi-account destination admission rejected the oversized payload before dispatch (" + reason + ")");
				}
				if (meter) meter.sample.wire = probe?.sample.wire;
			};
			return Object.assign(admit, { outputRoom: request?.outputRoom, ordinary: !!live });
		},
	};
}
