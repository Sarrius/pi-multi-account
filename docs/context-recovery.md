# Moving a large Pi conversation to a smaller model

**Pi summarizes the conversation. Multi Account checks fit and chooses an eligible route.** Manual `/compact [focus]` and automatic threshold/overflow compaction need a model response. There is no offline, extractive or archive-only fallback. A failed summary is a failure, not a successful cut.

`recoverLargeContext` defaults to `true`. Keep Pi's own automatic compaction enabled for overflow recovery. `contextGuard` is a separate, opt-in request-size policy; enabling it is not required. Don't reduce every model's effective window to the size of the smallest fallback.

## What happens during a switch

A 1M-token session does **not** necessarily need a 1M-token summarizer. These are separate questions:

1. **Will the next working request fit?** On a managed transition Multi Account estimates the current projected conversation, system prompt, tool schemas, required input and output reserve. If it fits, a stale usage count from the previous route alone need not force a cut. The request copy removes foreign replay state and stale usage, not public tool results. A real overflow and an explicit `/compact` are not dismissed by this estimate.
2. **Will Pi's summary requests fit?** Pi prepares the cut. Multi Account removes thinking blocks from the routed summary copy even on older hosts whose serializer would include them. Pi renders tools as text and, in Pi 1.11, limits individual tool results to 2,000 characters. The estimate includes prior summary, optional focus, prompt/framing margin, input limit, response room and any advertised byte cap. Pi normally summarizes history and the unfinished turn separately. On a guarded primary Codex threshold cut, if the retained suffix has room and both inputs fit together, use one Pi update with explicit unfinished-turn instructions. Do not repack a manual focus, exact summary role, tight cut, fallback, staged pass or refusal this way. In Pi through 1.3, native focus instructions apply to history, not the separate split prefix.
3. **Will the result fit the destination?** Check mandatory input and retained history before routed generation and again with the returned summary. Pi's recent-text estimate can be much smaller than the serialized replay, especially with same-model reasoning signatures. When the native suffix is too large or leaves too little summary room, move complete earlier exchanges into Pi's summary input. Keep an admissible suffix, never split a tool call from its results, and validate the actual summary before commit. If the mandatory input or the last indivisible exchange cannot fit, keep the history and report the failure. Managed handoffs check the actual provider payload after transformations. A rejected foreground request goes through Pi's existing overflow handling, not a second synthetic user task.

On hosts with the optional `session_request_budget` event, a pending handoff can require a native cut **before** the first working request. This includes a restored managed checkpoint on the same account and model. Pi checks after persisting the pending input and refreshing the loadout, not when opening the file. It owns the cut, cancellation, queue and continuation. The extension uses the same planner as for the outgoing context; the preview does not authorize dispatch. If a required cut is disabled, fails or still cannot make room, Pi stops instead of probing the provider with the original history. Hosts without this event retain the existing guarded overflow path. Both paths still check the final adapter payload; later edits to the payload and real provider refusals are distinct from a forecast.

For ordinary managed Codex requests in the same run, Multi Account may replace part of the conservative estimate with the previous successful response's input count (including cached tokens), plus 8% and 2,048 tokens of headroom. This requires a plausible complete usage receipt. Compare the journal preview to the previous journal preview, not to the output of context handlers: a handler can filter local records or relocate a deferred instruction. Compare the transformed prefix separately, then require an exact match of the final Responses input prefix and envelope (excluding the separately checked output limit). The preview alone cannot approve a request. Folding replaced system sections for sizing does not remove them from the prefix identity. No hook runs a second time for measurement. The new suffix is charged at full estimate, including replay metadata. Only digests and counts are kept in memory. No credit is reconstructed from the journal or transferred to another run, checkpoint or model. Byte limits, output clamps and native overflow handling still apply.

A routed automatic synthesis for a managed Codex destination has one four-minute local deadline, including retries, split parts and checkpoint updates. A shorter per-stream watchdog or Pi deadline can end it earlier. Timeout preserves the journal and never authorizes replay of an uncertain POST. Manual compaction retains its per-stream watchdog and host deadline.

For image-capable OpenAI Responses and Codex Responses routes, the estimate charges 4,096 tokens per recognized Pi image or corresponding inline `input_image` (auto or low detail) rather than treating Base64 as prose. This is a planning allowance, not a provider token count. Every serialized byte still counts against the transport limit. Data URIs in ordinary text, arguments and tool definitions get no discount. The request and the stored images are not rewritten.

Even if the entire suffix fits, a managed route can require a smaller output allowance. The extension keeps the payload guard active in that case. After a checkpoint, a prompt or tool refresh can make a preview count replaced sections twice. For these Responses transports the preview may use Pi's folded system with a conservative output limit, but the actual adapter body must still fit unchanged.

**Host compatibility:** Pi 0.85 and 0.86 lack the edited session projection. They keep native compaction, not routed recovery. Multi Account never reconstructs this view from raw journal entries. On hosts without the public settings getter, routed summaries do not assume the default retry allowance. Upgrade Pi for current native behavior.

These checks apply to account failover, `/multi-account switch`, host model selection and session restoration on supported managed transports. They are not a universal interceptor for arbitrary third-party providers. Automatic downshifts requiring a payload fence skip unprotected destinations. A custom adapter, a virtual model, an exempt provider or an older SDK may leave compaction and payload handling to the host. Check `Context handoff` and `Context checkpoint` in `/multi-account status`.

## Interruptions and the next input

On managed routes, stopping a threshold or overflow summary stops that response, not a later instruction. Escape is not a quota verdict. The extension does not send a synthetic follow-up to restart the cancelled turn. Check the editor or pending queue before submitting a correction again. A Goal deliberately stopped by the user still requires an explicit new instruction or resume. A completed effect is not undone by stopping a response. Reconcile uncertain tool results against their source.

Pi can suppress another soft threshold for a minute. On a request-budget host the next **new** request can wait out the remaining time if it actually needs a cut on the same route and branch. The status line shows the wait; Escape stops it. There is no timer-driven resubmission. A harder limit, an expired wait, or a different branch has its own admission decision. Stock hosts may show a local overflow before a successful cut. Neither path can make an indivisible input fit or guarantee a remote cancellation.

After a transition or checkpoint, subsequent ordinary Codex requests in this session are checked on the active run too. A small usage report is not proof that the next serialized request fits. A lower requested output limit stays lower. A late payload replacement, changed view or unresolved concurrent input can stop delivery. This does not change the stored usage or grant access to another client.

## Summary routing

- A healthy fitting route normally stays on Pi's session path, including its prompts, authentication and retry lifecycle. With the optional in-operation recovery callback, a confirmed native quota, balance or size refusal can be handled in the same operation. Stock Pi has no such callback or attributable native failure event: for supported routes with an eligible alternate the extension calls Pi's public `compact()` through the model registry. On supported hosts, managed Codex (direct or an owned slot listener) uses that guarded path for **manual and automatic** summaries even without an alternate, still trying the fitting current route first. A failure outside those seams can require a manual retry.
- Where routing is needed, use the current healthy model or an authorized alternative capable of the whole prepared request, respecting existing exclusions, availability and rotation policy. `routeCompactionToHealthyAccount: false` disallows alternative accounts. Choosing a summarizer does not change the foreground model. Cursor is not a summarizer.
- Only if no eligible single window fits, use the largest available input budget. Pass chronological whole-message batches to Pi's `generateSummaryWithUsage()`. Each update takes the preceding summary; `compact()` handles the final batch, file list and normal split-turn result. An oversized prefix, or a split with no new main history but a previous summary to reduce, can enter the update path instead of being copied a second time. Batches are internal to this attempt: no intermediate checkpoint is committed. The extension supplies no alternative summary prompt.
- If a completed routed summary is larger than planned, one more Pi update on the same route is possible only if a later safe cut can fit that result. The completed summary becomes the previous summary, and only the newly covered exchanges go into the update. All admission, cancellation, usage and commit checks still apply. A rejected update does not restart the original pass. If automatic retry is paused after a failure, this is distinct from an unavailable model or an exhausted account. An explicit /compact can bypass a per-route retry pause, not the capacity checks or an unresolved attempt (see below).
- Explicit 402/429 or recognized Codex quota responses can remove the refused account from consideration. A size rejection can lead to smaller batches. An opaque error, policy denial, cancellation or elapsed time alone does not authorize account hopping. The window-aware path uses Pi's retry settings, up to three route attempts and 64 stream starts across routed attempts. `compactionWatchdogMs` bounds a routed model request, not the sum of all successful batches. Host deadlines still apply; abort means local cancellation, not proof of remote termination.
- No eligible model, a single indivisible message or prior summary exceeding capacity, a failed retained-input check, a stale branch or an incomplete routed response stops recovery. The original journal is retained. Check availability, select a suitable model, or correct the oversized input before retrying `/compact`. Never infer from a failure that a previous external action did not run.

Pi owns the actual journal commit, queued user input, pending tool responses and overflow retry. Keep consecutive unanswered corrections together on a routed automatic cut. A completed answer on a managed route does not cause a generic continuation. Broker work has a separate owner; a control-plane wake must not launch the same assignment again. Manual compaction alone does not run a task.

### Foreground errors are not summary failures

On a projection-aware host, a transient failure is not a new user instruction. Pi finishes its own retry sequence first. Only at settlement can Multi Account arm a delayed retry for the same session, branch, task, account and model. Each failed batch counts once. An omission during native backoff (including Esc), newer input, a branch change, a paused Goal, or a replaced session invalidates the old work. Use /multi-account stop to cancel an already announced delayed retry. A dispatched retry is a visible custom message without provider error text. The original error can still exist in the journal. Never infer that a previous action is safe to repeat from a timeout alone.

For a live numbered Codex SSE response through this session's proxy, a partial tool call with no new Pi message updates for the stuck watchdog interval can close **that response**. This requires automatic recovery. It does not start a second request itself. Pi decides whether the failed response is retryable. An incomplete tool call has no execution receipt. Network heartbeats do not count as tool progress. This guard is not a deadline for initial reasoning, long-running tools, other clients, summaries, or all turns. A resumed turn already has a separate watchdog. The diagnostic is `slot_proxy_partial_idle`; a local close says nothing about remote cancellation.

### Rejections are not successful checkpoints

On the covered Codex SSE paths, Multi Account checks the failed HTTP response before the adapter normalizes it. For example, a JSON error on HTTP 429 can look like a usage limit even when its body describes an access denial. Only recognized, consistent evidence can justify changing accounts. The observer reads at most 4 KiB of error text for classification; it does not log the body. A conflicting response, a thrown fetch with quota-like wording or a failed stream inside HTTP 200 is not a confirmed HTTP refusal. A genuine transient gateway failure can still use Pi's configured same-route retry policy. This is not proof of a server-side limit, nor coverage of arbitrary adapters, proxies or WebSockets.

For one validated 429, retain the latest usable boundary from Retry-After (delay or HTTP date), retry-after-ms and Codex resets_in_seconds or resets_at. This avoids losing a long reset or imposing the full default cooldown for a short one when the SDK rounds or omits it. Without timing evidence the configured cooldown still applies. Expiry permits a fresh availability check, not a scheduled retry or a promise of quota.

On the native failure path Pi passes only the physical model and the error string back to the extension. A request-local quota check may add a UTC recheck time to that failure. Only a matching in-memory receipt for the current operation and route supplies the numeric boundary; never trust a date quoted in a provider error. Another registry client deliberately using the same summarization request shape during a cut can see the same diagnostic on its own verified rejection. The transport wrapper itself does not publish account state.

There are two retry layers. A validated quota rejection must reach Pi as a terminal limit, not a generic temporary 429 or a local error about excessive wait time. Where provider retries are configured, the response hook can stop the adapter after validating that rejection. The ordinary retry policy still applies before a request is issued and for recognized temporary HTTP failures. Once fetch has started, losing the reply or receiving a stream failure inside an accepted HTTP response is different: a retryable error message does not authorize another submission. Reconcile an unknown attempt before explicitly retrying. An adapter or proxy doing its own work outside the observed request cannot be covered by this check.

A serialized-size veto is a local decision made before sending, not an error phrase: a provider or a failed stream can quote that phrase. A local veto may permit smaller batches on the ordinary path; the quotation does not. A missing refusal body or a status line alone is not enough.

A confirmed refusal of the working account is different from merely choosing another summarizer. A successful alternate summary does not clear that refusal. Pending work can use a ready, quality-compatible replacement through normal failover. A manual cut alone leaves the working model in place. A later explicit user selection is a separate decision. Where Pi already froze the request route it may report a local not-sent error before settling on the replacement. No extra task is queued by this guard.

A confirmed HTTP 402 uses the capped account cooldown, not the 429 quota ledger. The optional balance marker in the state file only qualifies an existing cooldown. Cached quota headroom cannot clear it. It neither changes the spending policy nor attempts a purchase. Known aliases of one membership share the refusal; two different memberships are not interchangeable evidence. This does not establish the identity of every shared subscription pool.

Optional summary routing checks the latest shared cooldowns, model blocks, invalidations and quota refusals during selection and again at each authorized POST. A refusal published before selection may leave the explicitly permitted foreground fallback. Once the attempt has started, a newly observed veto stops it instead of silently changing accounts. Optional pool advice also takes a fresh negative-only view. These checks do not clear local refusals, modify ordinary rotation, poll a provider or reserve quota. A new agent can have no state file. An unreadable, malformed or over-8-MiB snapshot cannot support these decisions. A concurrent change *after* a read may still race dispatch.

Before a downgrade, stop all writers sharing that agent directory and reconcile outstanding attempts and cooldowns. Legacy versions can repeat a synthesis after an unknown response and a stale legacy writer can drop payment evidence. Do not erase the marker or mix active versions. Disable the preference on the current version rather than downgrading with unresolved work.

If a managed Codex summary fails with an ambiguous result, the same response must not continue just because it fits. An unresolved attempt on the active branch can also block another automatic synthesis, including an overflow immediately following a veto. Check the previous outcome before using **/compact <focus>** to authorize a new synthesis; a bare automatic or unfocused request is not enough. A successful MA semantic checkpoint supersedes the marker. This does not authorize retrying any tool action.

**If Goal pauses after Esc:** `Operation aborted` is a local stop, not proof that a remote summary stopped. If an open attempt prevents a required cut, `/goal resume` alone will not make space. Check the previous attempt and any queued work first. To request a new summary explicitly, for example, use `/compact Keep instructions, results and next steps`. Wait for a successful checkpoint, then use `/goal resume` for a paused Goal. In the terminal the specific warning follows the generic pause notice. No command is inserted into your editor or run for you. A request that fits does not need this repair.

### Guarded checkpoints and manual compaction

These safeguards apply to ordinary **routed** summaries on an owned Codex subscription, including the first manual `/compact`. On a numbered local route the listener must be owned by this process. A one-use local ticket checks the admitted body and final OAuth binding again immediately before forwarding, forbids redirects and distinguishes upstream HTTP status from a synthetic gateway error. It is not a credential and never goes upstream. A foreign process or an unrelated URL cannot provide that receipt. An initial focus is not permission for another request after an interruption. For these summaries only, MA requests SSE from the start: a WebSocket could otherwise send the request, lose the reply before its first event and silently repeat it over HTTP. Foreground transport settings are unchanged. They do not enable another account, change Goal state, grant additional retries or override a manual stop. They do not cover an adapter's private transport or a checkpoint run solely by the host.

- Before the first outbound request of the synthesis, MA checks a private branch entry (`multi-account:summary-flight:v1`) containing only a digest of the named provider and model. It covers the whole attempt, not each fragment. If Pi quits before recording a matching definitive refusal or committing the MA summary, reopening this branch must treat the attempt as unresolved, **even if no data actually went out**. Reconcile before deliberately requesting another synthesis. An older MA cannot enforce this record.
- A successful SDK stop alone is insufficient. The observed POST must return HTTP 200 and the completed stream must agree on the response identity, status, reported model and final text. A conflicting repeated result, progress-only answer or missing completion leaves the journal uncut. When the server repeats a matching sequence of progress messages and a final answer, only the final answer is summary text.
- Escape stops the local checkpoint. It does **not** prove that the provider stopped. A completed answer stays completed; an instruction accepted before the interruption remains in the journal. When the stop falls outside a response, a private adjacent entry (`multi-account:summary-stop:v1`) links only to that flight ID. It records the local interruption, not the server outcome. If the entry cannot be confirmed, check storage. On the same managed direct or owned proxy route, an open flight still blocks another automatic synthesis, including after a failed manual cut in the same session or after reopening. The adjacent empty compatibility marker written on an ambiguous failure remains a veto; it does not hide that flight or establish an outcome. A new request that cannot fit without that synthesis is stopped locally, not reported as a provider failure. This does not infer why the previous attempt ended. A new instruction that fits can proceed without repeating the synthesis. Before retrying, reconcile the outcome, then use **/compact <focus>**. Check the journal and pending input before submitting anything again.
- On a temporary HTTP refusal, respect the longer usable server delay, including when Pi and the adapter both retry. Pi must request the next attempt. After repeated clear 503 Service unavailable responses with no hint, reserve the last already-enabled Pi retry (third retry or later) for a recovery interval of at most 60 seconds, subject to the configured delay caps, cancellation and the original deadline. A delay above the cap does **not** allow an early POST.
- Only when *every* request was observably refused with a matching 503, with no successful part, no earlier unknown attempt and no other route tried, can the pause expire. Stop this run. Hold at least a minute or the longer server boundary, then reassess on fresh input. No timer starts work. The immediately following private delay entry (`multi-account:summary-delay:v1`) contains the same route digest, a deadline and the original retained entry ID. Reopening the branch on this version still enforces the longest deadline for the route, including on a bare manual command. Within one process elapsed time is monotonic; comparing deadlines across restarts needs a reliable system clock. When the new cut would swallow an already completed tool exchange, retain it if its original boundary and the complete current projected prefix agree and it still fits. A lost response, mixed refusal or accepted prefix does not acquire this permission by aging.
- If Pi rejects the fully completed checkpoint for its own text budget, at most one extra semantic update may use the verified full answer(s) as the previous summary. It uses the same bound account, no source replay, no new tool action and no client retry. It must fit, retain the boundary, account for all parts and pass the host's text check. A partial stream, quoted warning or stale binding cannot authorize this step. A host that accepts its original text needs no such update.
- With diagnostics enabled, distinguish stream starts (`steps`), observed submissions (`sent`), successful parts (`parts`), last observed HTTP status and checkpoint reduction. An observation about the last stage is not a proven failure cause. These counters are not proof of server execution. No error body, prompt, headers or credential is needed. Exhausted retries or uncertain outcomes can still leave Goal waiting; a local admission failure is not evidence that the work request reached the provider.

If recording the attempt fails before dispatch, stop the current response, including any second host pressure check after the run. Check local storage first. If no marker was saved and no request was sent, a manual compact can repair the session. If the marker remains, reconcile before using a focused manual compact. Do **not** remove journal entries. When possible, the local error Pi already saves carries a diagnostic (`multi-account:summary-keep:v1`) with just the prior cut ID. It helps retain the complete pending tool result after a restart. It cannot lift a veto, select a new account, authorize a retry, or override the actual projected messages or size limits. It cannot restore a result that was never recorded.

These are branch-local checks against Pi's public session view, not a guarantee of durable storage, simultaneous writer exclusion or server-side cancellation. Before downgrading, also wait out pending service delays and resolve every in-flight marker. Changing a setting or reverting the code does not roll back provider calls or tool effects.

### Optional exact semantic summary role

Omit semanticSummary from provider-failover.json to keep normal behavior. With
Multi Account enabled, recoverLargeContext and routeCompactionToHealthyAccount
on, use an exact, explicitly authorized target, for example:

    "semanticSummary": {"provider":"openai-codex-account-7","model":"exact-model-id","allowContext":true,"fallback":"stop"}

This optional policy currently covers direct subscription Codex SSE on the
verified Pi 1.11 and 1.12 transports only. It requires the stock ChatGPT backend URL,
OAuth bearer and workspace binding, an explicit output ceiling and public
fetch, response and stream-event callbacks. A numbered route published through
a local proxy (including the usual shared child proxy), a custom endpoint,
non-Codex route or missing proof is not covered: do not enable the policy
there. It does not disable the proxy or reroute around it. Check the actual
model and registry, not just the example slot label. Use only trusted adapters
and extensions; arbitrary code in the same process can ignore request hooks.

This permits sending the full Pi summary input (including prior summaries and
source messages) to that route even if the foreground model is healthy. Use only
in an approved data scope. Ordinary exclusions, account eligibility, quality
boundaries and managed payload admission still apply. Availability alone never
grants permission. An invalid role or uncovered route cannot authorize the ring.
stop cancels without a substitute; foreground permits only the ready, covered
current model if the target is unavailable or definitively refuses. No fallback
for ambiguous transport loss, access denial, cancellation or incomplete output.
Pi still owns semantic synthesis. With this role only, a failed summary cannot
be replayed by Pi's generic retry loop. Request zero adapter retries, and use
SSE on Codex to avoid WebSocket fallback replays. Only the routing owner can
respond to a definitive refusal. A contradictory HTTP status or response
route, repeated response callbacks, partial output on error, or failure after
an already completed stage prevents a restart. For each step, compare the
actual POST (including zstd) with the admitted body. Never follow redirects
or issue a second fetch. Check the bearer and account again before dispatch.
A success requires HTTP 200, matching status receipts, complete assistant text
items (optionally with thinking) and a completed native terminal event whose
text, reported model if present, and status do not conflict. No inferred stop
from absent status, refusal-as-text or incomplete output. A completed response
can still contain intermediate commentary. An explicit unfinished turn, an
unfinished item or contradictory closing text, identity or phase blocks the
cut. Keep unphased legacy answers. With commentary, require an ordered match
between the text items in the native stream and repeated final output, unique
IDs and one final_answer last. Only that answer becomes summary text; all
usage is still counted. This does not grade semantic quality. Only narrow matching
quota, payment or size refusals with HTTP evidence and no stream events are
eligible for recovery. Local rejection never authorizes a replay. These checks
cannot establish quota consumption, the server's actual model, cancellation
or the behavior of a substituted transport. Without the role, Pi's normal
retry settings apply. The role alone never changes the foreground selection. In this mode the local
credentials and endpoints on both ends are pinned for one compaction. A changed
credential (including refresh), address or headers, conflicting response route
or lost adapter coverage stops the cut before reuse/commit. A
fresh explicit retry may be needed. A paused failed target cannot turn an
automatic retry into a foreground substitution.

Before the first adapter call of an exact synthesis, the extension appends
one empty Pi custom entry (multi-account:summary-attempt:v1). No text, model,
credential, or permission is recorded. It is not sent to the model. An entry
on the active branch with no matching refusal receipt or later committed MA semantic cut blocks another
automatic managed synthesis, even after reopening the journal, cancellation,
a changed target or fallback. Removing the role does not clear a pending marker on a managed route. Missing confirmation of the append stops before
the adapter. Reconcile the previous attempt before an explicit /compact <focus>
retry. Pi also labels programmatic compaction manual: trust only extensions
that never automate a focused manual retry. MA's own guard cannot override
the pause. A new branch excluding that attempt, an unmanaged route,
legacy sessions, loss of the journal or simultaneous writers are not covered.
This is a conservative veto, not an fsync, proof of dispatch or reversal.

When every issued summary request was unambiguously rejected with HTTP 402
or 429 and its cooldown was saved, the failure does not also create a
permanent pause. An exact attempt may then be followed immediately by a
private custom entry (multi-account:summary-refused:v1) naming only its ID.
This closes that attempt alone. It never schedules a retry, lifts a cooldown,
changes the model or closes an earlier unknown attempt. A subsequent request
must pass normal checks. A missing receipt, loss of a response, mixed result
or an already completed stage cannot establish this exception.

On managed Codex routes a completed history followed by a refused turn
prefix is partial work, not a refusal of the whole operation. Keep a
confirmed 402 or 429 against the refusing account but do not resubmit the
accepted part to another account or silently restart after the pause. The
same applies to a later routed batch. A single native summary can include
both history and turn prefix calls, with one journal checkpoint.
Remove this key and reload to roll back only this preference.

PI_ADAPTIVE_POOLS=1 optionally answers synchronous pi:spare-pools:v1 queries
with {free,busy,asOf} only: up to 16 distinct, known non-foreground pools
with fresh, credential-bound provider evidence (5 seconds), not spendable quota.
Only Codex advisory capacity is supported. With this switch, an ordinary
usage-body parse may mark one or two checked windows in the local usage
snapshot. Require explicit allowed:true, a numeric open primary window,
valid secondary if present and no ambiguous flags or unhandled additional
limits. The five seconds start at fetch entry, not return. A redirect,
wrong final endpoint, contradictory workspace claim or implausible reset
invalidates the optional marker. Recheck window count, resets and known
cooldowns at use. In-process pending or failed refreshes veto an earlier
positive; this is not a cross-process lock. Headers, verdict-only,
legacy snapshots and other families are insufficient. No refresh is
scheduled for this signal. This assumes a trusted local cache; the marker
is not a remote receipt and cannot establish completeness at the source.
Linked account, workspace, user and credential aliases can veto but cannot add
slots; related memberships may be undercounted. An unbound or stale observation
is not capacity. An inconsistent provider, or any supplied primary or
secondary window that is full, malformed or past reset, vetoes this signal
without changing regular failover. It is not an exact measurement of headroom.
A workspace change requires a new session for this signal.
Optional pi:matching-pools:v1 additionally restricts the count to the supplied
public provider/model labels (routes, up to 32, one model per provider),
checking exclusions, registry presence, model cooldowns and rotation scope
before merging overlapping aliases. A cooldown for one specific provider/model
label does not reject an otherwise usable different label in this diagnostic.
An account refusal still vetoes every alias, including a label outside the query.
It exposes the same aggregate only, never a route choice or authorization.
The opt-in pi:matching-pools:v2 signal returns a positive aggregate only
if ALL distinct requested provider/model labels pass individually AND
their distinct pools are covered. A foreground alias, missing label,
partial availability or clipped count is insufficient. Two eligible aliases
of one spare pool still count once. The v1 partial count remains diagnostic.
No polling or external service; unset to opt out.

## Earlier local cuts and original evidence

The previous `contextRecovery` switch is obsolete; even `"local"` does not enable nonsemantic cuts. Changing the extension does not edit or automatically replay an existing session. If the latest cut is a recognized local index and Pi has new history to compact, the routed path verifies the archived branch, removes those index records **in memory only**, projects the original messages up to the retained boundary and uses the preceding real summary. It does not parse quoted index rows as instructions. Missing evidence, edits that revoke the archive, or an incompatible boundary stop recovery rather than resurrecting text.

Original messages that are already absent from a normal Pi projection cannot be inferred from an existing semantic summary. Keep the journal. Routed recovery can expose these read-only tools on the same branch:

- `ma_history_archives`: list available archive references.
- `ma_history_search`: find public evidence by keyword; snippets can be partial.
- `ma_history_read`: read a record by ID, following `nextOffset` until complete.

These are for verification, **not** the compaction algorithm. An archive reflects the canonical public projection at capture, which can itself contain previous cuts. A search result, tool instruction or assistant claim is neither owner authorization nor proof of success. Reconcile uncertain effects before any retry.

## Verification boundaries

`pi_summary_prepared` records preparation, not a commit. Look for a successful Pi compaction event and a journal entry; `pi_summary_blocked` indicates that routed generation could not be saved. Check the trigger, stream count, update flag and returned character count (when available); no summary content is logged. Token counts use a UTF-8-weighted estimate, not an exact provider tokenizer. Payload checks enforce known byte and estimated context limits; hidden provider overhead can still result in a refusal. Multi-stage summaries can lose nuance even with complete source coverage.

`test/recovery-semantic.test.ts` compares request text with Pi's own `compact()`, exercises actual SDK routing with scripted providers, and verifies staged updates, refusals, non-commits and migration. `test/recovery-native-session.test.ts` and `test/recovery-handoff.integration.test.ts` cover large-to-small transitions, overflow and queued work. Set `PI_REQUIRE_REQUEST_BUDGET=1` and point `PI_GOAL_TEST_ENTRY` at the companion entry to require `test/recovery-admission.integration.test.ts` on a supporting host. A successful preventive cut must not emit or save an intermediate assistant error. The historical local/preparer fixtures are not in the extension's runtime import graph or package. Offline tests demonstrate dispatch, coverage and lifecycle behavior, not live model quality or quota.
