import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as ai from "@earendil-works/pi-ai";
import { RECOVERY_VIEW, type createRecoveryArchives } from "./recovery-archive.ts";
import { recoveryProjectionKey } from "./recovery-compaction.ts";
import { RECOVERY_TOOL_NAMES } from "./recovery-tools.ts";
import { destinationBudget, fitsDestination, fitsProtectedPrefix, planDestination } from "./recovery-window.ts";

const identity = (model: any) => JSON.stringify([model?.provider, model?.id, model?.api, model?.contextWindow, model?.maxTokens,
	model?.maxInputTokens, model?.inputLimits?.maxRequestBytes]);
const projection = (ctx: any) => ctx.sessionManager.buildSessionProjection().entries
	.flatMap((entry: any) => entry.messages).filter((message: any) => message.role !== "system");

/** A handoff owns only a model-facing view. The session manager remains the
 * one source of truth, including when moving back to a larger window. */
export function createDestinationHandoff(pi: ExtensionAPI, archives: ReturnType<typeof createRecoveryArchives>,
	available: (ctx: any, model: any) => boolean, epoch: () => number) {
	type Request = { epoch: number; key: string; archiveId?: string; outputRoom: number };
	let target: { ctx: any; route: string; request?: Request } | undefined;
	const active = (ctx: any) => !!target && identity(ctx?.model) === target.route && available(ctx, ctx.model);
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
	const preview = (ctx: any, model: any, pending: any[] = []) => {
		try { return planDestination([...projection(ctx), ...pending], ctx.sessionManager, model, settings(ctx, model)).kind; }
		catch { return "blocked"; } // Never break activation or fall through to a spent summarizer.
	};
	const begin = (ctx: any, model: any) => {
		target = undefined;
		if (!available(ctx, model)) return;
		try { destinationBudget(model); } catch { return; }
		target = { ctx, route: identity(model) };
		// Tool declarations must be active BEFORE Pi assembles the next request.
		if (preview(ctx, model) === "excerpt") activateTools();
	};
	return {
		settings, activateTools, begin, active,
		managed: (ctx: any) => !!ctx?.model && available(ctx, ctx.model),
		beforePrompt(ctx: any, event: any) {
			if (!active(ctx) || pi.getActiveTools?.().includes("ma_history_read")) return;
			const content = [{ type: "text", text: event.prompt ?? "" }, ...(event.images ?? [])];
			if (preview(ctx, ctx.model, [{ role: "user", content }]) === "excerpt") activateTools();
		},
		pending: () => !!target,
		reset() { target = undefined; },
		supports(ctx: any, model: any) {
			return available(ctx, model) && fitsProtectedPrefix(model, settings(ctx, model));
		},
		restore(ctx: any) {
			target = undefined;
			if (!available(ctx, ctx.model)) return;
			const last = projection(ctx).reverse().find((m: any) => m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted");
			const branch = ctx.sessionManager.getBranch();
			const hadView = branch.slice(branch.findLastIndex((e: any) => e.type === "compaction") + 1)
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
			if (plan === "excerpt") activateTools();
			return plan === "full" || plan === "excerpt";
		},
		project(messages: any[], ctx: any) {
			if (!target || !active(ctx)) return;
			target.request = undefined;
			const key = recoveryProjectionKey(ctx.sessionManager);
			// context_with_system includes the effective prompt and tool changes
			// after ordinary context transforms, not the pre-prompt estimate.
			const options = settings(ctx);
			const system = messages.filter(m => m.role === "system");
			if (system.length) options.protectedText = JSON.stringify(system);
			const plan = planDestination(messages, ctx.sessionManager, ctx.model, options);
			if (plan.kind === "blocked" || plan.kind === "compact") return;
			const request = { epoch: epoch(), key, outputRoom: plan.outputRoom };
			if (plan.kind === "full") {
				target.request = request;
				return { messages: plan.messages };
			}
			if (!pi.getActiveTools().includes("ma_history_read")) return;
			const declared = (ai as any).getCurrentTools?.(messages);
			if (system.length && declared && !declared.some((tool: any) => tool.name === "ma_history_read")) return;
			ctx.signal?.throwIfAborted();
			const id = archives.cover(plan.ids, descriptor => pi.appendEntry(RECOVERY_VIEW, descriptor));
			const rendered = plan.render(id);
			target.request = { ...request, archiveId: id };
			return { messages: rendered };
		},
		settle(message: any) {
			if (target && message?.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted" &&
				message.provider === target.ctx.model?.provider && message.model === target.ctx.model?.id && !target.request?.archiveId)
				target = undefined;
		},
		bind(model: any, options: any) {
			const owner = target;
			if (!owner || options.sessionId !== owner.ctx.sessionManager.getSessionId()) return;
			const { ctx, request } = owner;
			const admit = (payload: unknown, actual: any) => {
				options.signal?.throwIfAborted();
				if (owner !== target || owner.request !== request || !active(ctx) || owner.route !== identity(model) || owner.route !== identity(actual) ||
					(request && (request.epoch !== epoch() || request.key !== recoveryProjectionKey(ctx.sessionManager) ||
						(request.archiveId && (archives.list().items[0]?.archiveId !== request.archiveId ||
							!pi.getActiveTools().includes("ma_history_read"))))))
					throw new Error("multi-account destination changed before dispatch; original history retained");
				if (!request || !fitsDestination(payload, actual, settings(ctx).reserveTokens)) {
					// Pi owns the one native compact-and-retry. Never queue another task.
					throw new Error("maximum context length exceeded: multi-account destination admission rejected the oversized payload before dispatch");
				}
			};
			return Object.assign(admit, { outputRoom: request?.outputRoom });
		},
	};
}
