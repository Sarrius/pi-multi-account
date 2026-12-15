# Recovering a large context on a smaller model

`recoverLargeContext` defaults to `true` on hosts exposing canonical session projection. It is separate from `contextGuard`. A 1M-token model does not inherit the window or compaction threshold of a 272k fallback. There is no quota prediction request, background summarization or requirement for a last successful call to the old account.

## What happens

Automatic failover (including a delayed wake), `/multi-account switch`, Pi's native `/model` selection and reopening a branch with a pending handoff use the same planner on supported managed routes. It previews the public session projection and then checks the actual outgoing context with its system prompt, tools and new input. A threshold check based on old usage can be deferred when this view fits or while Pi still has an input to drain. This does not suppress a provider overflow or an explicit `/compact`.

1. **Keep the full history when it fits.** The request copy drops foreign thinking and replay signatures, and resets stale assistant usage so Pi can estimate the new input. The model definition and journal statistics are not rewritten.
2. **Prefer reversible excerpts.** Only older, large, unmodified text results in complete successful tool batches are candidates. User messages, tool calls, recent results, the latest batch, errors, incomplete batches, images and history lookups stay intact. Each excerpt keeps its call association, beginning and end, and cites the original entry and archive. This step makes no model call. Switching back to a large window can use the original results again.
3. **Prepare a native checkpoint if necessary.** If the projected request still does not fit, the managed provider wrapper refuses it before dispatch. It also checks the final serialized payload **after caller replacements and owned provider shaping**. Pi owns the native compact-and-retry path. For an in-run automatic handoff, Multi Account waits until `agent_before_settle` to decide whether a continuation is still needed. This lets Pi deliver input held by the terminal during compaction. A newer prompt, cancellation or failed checkpoint stops the pending wake.

The extension reads the current canonical public context in chronological, bounded pieces. An available native model builds a handoff containing the current task, decisions, constraints, completed and uncertain actions, dependencies, source references and next step. Preparation cannot run tools or commit partial summaries. The active session's reasoning setting is retained. Output headroom for a capable summarizer is now up to 32,768 tokens (subject to the model's output and context limits), rather than a fixed 16,384-token ceiling; this still does not guarantee a usable answer at high effort. Preparing a large history can require several model requests and may be slow.

Only complete, nonblank, bounded output can become a native checkpoint. A small part of the summary budget is reserved for whole recent user records or a citation, independent of the generated text. They are historical evidence, not new tasks. A metadata-only anchor avoids retaining an oversized tail beside the summary. After this step, returning to a larger model does **not** automatically expand a native checkpoint: use the archive for earlier evidence.

The transition guard stays active while the destination needs excerpts. It ends after a successful assistant response using a full view. A changed model, invalidated projection, superseding input or lost archive access can stop a prepared request; no other session's payload is adapted.

## Reading original evidence

Recovery activates three read-only tools:

- `ma_history_archives`: page through archive references on the active branch.
- `ma_history_search`: search the latest or selected archive with up to 16 keywords. Matching more distinct terms ranks first; ties favor later records. This is not an exact-phrase query.
- `ma_history_read`: read an entry by its cited ID, following `nextOffset` until complete. Without an explicit archive, it can locate citations from earlier recovery checkpoints.

Search snippets can be partial. Ranking is not approval, current truth, or a completeness guarantee. An attempted action with no result must be reconciled, not repeated because its receipt was absent from a summary. Tool/custom/assistant text is not owner authorization.

The archive preserves **the public canonical context available when recovery began**. That includes existing summaries as summaries; it does not claim to reconstruct originals already absent from that projection. Private thinking, signatures and private tool details are not exported. Context edits are honored. Later edits to a captured view's ancestry invalidate that view rather than resurrecting removed text; omitting a newer failed attempt does not revoke unrelated earlier evidence.

Reopening the same saved session restores references without copying transcripts into a second database and without resuming unfinished automatic work. Branch departure, another session/file, changed source projection or unavailable host support fail closed. Do not delete the native session journal if its archives are still needed.

## Bounds and failure behavior

- Captured source: at most 32 MiB of public record data. At most two committed views plus the in-flight source are cached; older references reconstruct from the native journal.
- Preparation: at most 64 generator invocations within `compactionWatchdogMs` overall; an invalid completion can repeat the same source batch once, and no partial checkpoint is committed. Native transport retries are not claimed to be separate helper invocations.
- Destination input: local token estimate against the selected model's window and any input cap. Reserve room for response and reasoning, including Pi's model-specific `reserveTokens` when available. An oversized output ceiling can be reduced to the available room; smaller caller limits are not raised. Serialized requests also have an independent 16 MiB ceiling or the declared `inputLimits.maxRequestBytes`, whichever is lower.
- Preparation only: bounded by `min(262144, floor(summarizerWindow * 0.7))` UTF-8 bytes, the preparer's remaining input allowance and the transport cap, with framing headroom. This batch limit is **not** subtracted from the destination system prompt or applied to the foreground request.
- Summary and archive notice: up to 16,384 bytes, reduced for small batches or limited destination headroom. The text preparer runs only during compaction and can consume provider quota.
- Retrieval: paginated 2048-byte source replies, with a 4096-byte tool-text ceiling.

Token estimates weight UTF-8 size and multibyte text. They are **not an exact tokenizer or a guarantee about opaque provider-side state**. The final managed-payload check is distinct from preparation's application-JSON bound.

Cancellation, a new owner input, stale session/branch, deadline, invalid summary or insufficient protected-context space stops preparation without committing a partial checkpoint. Original context remains. After a failed preparation, further automatic attempts with the same summarizing model in that session are paused even if more user input arrives; adding input does not repair a rejected summary. A different summarizing model or explicit manual `/compact` can start a new bounded attempt. A successful compaction clears the pause. This pause is per running extension instance, not a cross-restart journal. No summary can be generated without available compute. The preparer is text-only: native image blocks stop recovery before inference rather than being misrepresented as understood base64 fragments; unknown public block types also fail closed. Recovery does not guarantee that a model understood every dependency correctly.

Automatic compaction must be enabled in Pi for the native overflow recovery path. `continueAfterCompaction` still controls the extension's extra automatic-compaction wake; Pi's own overflow retry remains native. `routeCompactionToHealthyAccount: false` prevents choosing another summarizing account when the current one is unavailable.

Cursor is not used to generate recovery summaries. Opaque or unmanaged destinations without an owned admission wrapper, unknown windows, and windows below 8192 tokens are not silently certified: automatic smaller-window switches to those destinations are skipped. Coverage checks the effective registered stream and model API, not just a provider name; replacing that stream during activation stops the automatic chain. Explicit user model selection remains available. Older hosts without public canonical projection retain their existing behavior, without attempting raw-journal recovery.

Set `"recoverLargeContext": false` in `provider-failover.json` to disable this feature. Invalid explicitly provided values also disable it; an omitted value enables it on supported hosts. This setting does not change account credentials or ordinary context-guard configuration.

## Diagnostics and evidence limits

`source_recovery_prepared` records pass/piece counts and the archive reference, not source text. `source_recovery_blocked` reports why preparation stopped. Rejected responses now carry a fixed issue suffix (`empty`, `length`, `tool_calls`, `oversized` or `invalid`) without response content; the historical `recovery:response` message alone cannot identify which one occurred. `source_recovery_route_unsupported` identifies a destination that lacks supported admission.

An opaque `{"detail":"Bad Request"}` from Codex is a separate failure from `recovery:response`: the body alone does not identify a rejected field, model incompatibility or quota. When provider response hooks are available, `foreground_provider_http_failure` records only HTTP status and model/route, not the request or body. The extension now warns that this generic error is not quota evidence and suggests a different model or manual compaction instead of pretending to know the rejected field; it does not automatically replay or poison the account. Do not repeatedly submit the same request or mark the account exhausted from that generic body. A different model succeeding on the same session is useful evidence, not proof of the original rejection's cause.

`test/recovery-handoff.integration.test.ts` exercises a 1M → 272k transition with a large protected prefix and stale 430k usage, cross-API failover, manual and native switches, queue ownership, return to the larger model, session reopen and both recovery paths. Native lifecycle tests also cover oversized-request rejection, immediate/preflight/delayed-quota fallback, the base provider, multi-pass preparation, bounded output-headroom recovery, one checkpoint, retrieval, one file read, invalid-summary refusal and restoration from the saved journal. They also change input, edit context and abort in a later compaction handler, proving the final result-accessor fence runs after all handlers and before native journal append on the qualified Pi 1.1 and 1.3 hosts. Keep these ordering tests when qualifying a host upgrade. They use synthetic transports to make lifecycle assertions deterministic. Separate live synthetic qualification, when reported, is a capability check—not a reliability rate, a lossless-understanding guarantee or proof for every 600k-to-200k transition.
