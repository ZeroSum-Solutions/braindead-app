# M6: agents (inquiry follow-up and agent kinds)

Status: contract for M6 (2026-10-20), revision 8 (2026-12-24). Code follows this file; a change to a
numbered rule needs a new revision of this file first. Revision 2 (2026-10-22 audit, B5-01,
B5-02): G-8 adds the skip reason `superseded`, for an inquiry the customer followed with a newer
request before its draft committed (the draft action re-checks G-7's latest-request condition
under the customer's row lock), and G-10 names the database guard that keeps closed runs as
they are. Revision 3 (2026-10-22 audit B3, review round 2): G-4 and G-5 read the draft's time
after its locks. Revision 4 (2026-10-22, phase 2 specs): adds G-14..G-21: agent kinds, usage and daily cost caps, `stalled` runs, an abort signal and usage on the
model port, real model adapters per lane, templated reminder and review kinds under a standing
template approval (`approvals.md` A-15), and a document intake kind. G-1..G-13 are unchanged,
and so are `agent_followups` and the M6 tests; where a new rule replaces part of an old one
(G-9's port, G-13's `FOLLOWUP_MODEL`), it says so and takes effect when it is built.
Revision 5 (2026-12-24, ZSB-28): adds G-22, one model budget per company that every agent kind
shares, above the per-kind caps of G-15, which stay. G-15's worst case covers the complete
provider request, G-17's port measures it, and the stop reason `company_budget` joins G-16's check.
Revision 6 (2026-12-24, ZSB-29): adds G-23..G-27: seats, durable tasks with leases, retry rules, and
delegation between seats for booking and order replies. G-1..G-22 are unchanged. Revision 7
(2026-12-24, ZSB-29): adds G-28, the tenant stop. Revision 8 (2026-12-24, ZSB-29): adds G-29, the
follow-up run as a task, which changes who may continue an open run (G-6, G-13).

Build state (checked against the code on 2026-11-22, ZSB-45; this note changes no rule):
- Built: G-14 (kinds, per-kind settings, kills and actors; `agent_decisions`), G-15
  (`agent_model_calls`, the daily cost cap, `agent.cost.warn`), G-16 (`agent.run.stall`), G-17
  (the abort signal and usage on the port) and G-20 (review requests under marketing consent).
- Built in part: G-18. The Cerebras and DeepSeek adapters, `AGENT_KIND_LANES` and the lane
  guard at start run, but no hosted entry point uses the no-personal-data lane yet:
  `AGENT_MODEL_NO_PERSONAL_DATA` is parsed and then ignored. G-19: templates, revisions,
  standing approvals and the reminder and review queue actions run. The wording-suggestion
  route exists, but no hosted entry point passes a suggestion model, so it answers 404 on
  preview and production (`apps/api/README.md`).
- Built on 2026-12-24 (ZSB-29): G-23..G-29. The follow-up agent's runs are the only tasks yet; nothing
  queues or works a `booking_reply` or an `order_reply`.
- Not built: G-21 and the receptionist (`voice-receptionist.md`). `document_intake` and
  `voice_receptionist` cannot be turned on (`Conflict` `kind_not_available`).
- Built: G-22 (2026-12-24), for every `agent_model_calls` caller and for browser task steps, with
  the stop reason, the status figures, the Agents screen and the plan page (`plans.md` PL-26).
- Hosted: the workers project sets `FOLLOWUP_AGENT`, `AGENT_MODEL_PERSONAL_DATA=cerebras` and
  `CEREBRAS_API_KEY` for both preview and production. On 2026-11-22 a scheduled preview run for
  the demo tenant drafted a reply through Cerebras `gpt-oss-120b` and recorded its model call
  (outcome `ok`, 460 input and 177 output tokens, 294 micros) (ZSB-45).

Scope: one agent. It finds website inquiries nobody has answered, asks a model port for a
follow-up email, and leaves it in the Inbox as a draft with a pending send proposal. An owner
reads it and approves, edits by discarding and redrafting, or discards it. The agent never
approves and never sends. Caps, quiet hours and two kill switches bound what it may draft; every
run and every decision it makes is recorded. Revision 4 adds four more agent kinds on the same
tables, switches and records (G-14): appointment reminders and review requests sent from an
owner-approved template, document intake proposals for an owner to approve (not enabled yet,
G-21), and the voice receptionist's usage and caps (`voice-receptionist.md`).

Out of scope: SMS follow-ups by the inquiry agent, a vision lane, delegation between agents beyond
G-27's two reply types, billing model usage to the wallet. The scheduler that runs the agent
on a timer is G-13. Revision 4 adds four more kinds and real model adapters (G-14..G-21).

## Evidence and decisions

- Plan (approved 2026-10-18): "M6 one inquiry follow-up agent with approval, caps and kill
  switch".
- Inbox (`inbox-home.md` I-1, I-5..I-7): a reply is fixed once drafted, its send is the action
  `inbox.reply.send` that only runs under an owner's stored approval. The agent writes the same
  `inbox_replies` row and the same `approvals` proposal a member draft does, so the owner's
  existing approve, discard and delivery path handles agent drafts unchanged.
- Approvals (`approvals.md` A-5..A-9): a proposal records `requested_by`; only `approve`
  decides; the decider runs the send. The agent's proposal names the agent as requester.
- Delivery (`delivery.md` D-6, D-9): consent and suppression are re-checked at delivery. The
  agent checks them before drafting too, so a person who opted out is never written to and
  their details never reach the model.
- Public intake (`public-intake.md` P-3): a server-built principal per tenant runs through the
  shared dispatcher with its own `authorize`. The agent uses the same pattern.
- Revision 4 input: `docs/integrations.md` ("Agent kinds and real model", "Model lanes for
  tenant work") and the 2026-10-22 research on agent kinds, checked against the repo:
  `agent_settings` is keyed by `tenant_id` alone and `agent_runs.agent` allows only
  `'inquiry_followup'` (`supabase/migrations/20261020800000_followup_agent.sql:8,54`); the port
  is `FollowUpModel.draft(prompt)` with no signal or usage (`packages/core/src/agents/model.ts:8`);
  `FOLLOWUP_MODEL` accepts only `fake` (`apps/api/src/followup/config.ts:23`). Bookings have only
  the status `confirmed` (`booking.md` B-24), and contact consent is per channel with no purpose
  (`crm.md` C-9); intake grants carry the purpose `marketing_updates` (`public-intake.md` P-8).
- Paperclip is ideas only, decided 2026-10-22 (supervisor brief): not the client
  runtime, no agent org chart, no ported code. Its ideas (a cost ledger, a budget with a warning
  level and a hard stop, run events, a watchdog for silent runs) are written fresh here.
- Model lanes, decided 2026-10-22 (coordinator, standing approval), as `docs/integrations.md`
  "Model lanes for tenant work": client personal data never goes to DeepSeek. Text that may hold
  personal data uses Cerebras; DeepSeek Flash only serves work with no personal data; the
  personal Gemini key is never used for client production traffic; vision has no approved lane
  yet, so any work that needs vision waits (Known limits). G-18 enforces this.
- Standing approval for reminder templates, decided 2026-10-22 (coordinator, standing
  approval): an owner approves a template revision once; every send from it still goes through
  the outbox with consent and suppression checks; any change to the template (wording,
  variables, channel, timing) creates a new revision that needs approval again, and the old
  approval no longer covers sends. Written as `approvals.md` A-15; G-19 and G-20 use it.
- Review requests need `marketing_updates` (marketing) consent, decided 2026-10-22 (supervisor
  brief). G-20.
- Durable tasks and delegation: ADR 0004 replaces the earlier "no agent-to-agent delegation". The
  companion delegates typed tasks, first for booking and order replies, and every outward step still
  needs an owner's tap. G-23..G-27.

## Numbered rules

**G-1. The agent principal.** Each tenant has one agent actor,
`agentActorId(tenantId) = derivedId(tenantId, "followup-agent", "actor")`. It is no member and
holds no permission. Its `authorize` admits only the four agent actions (G-6); every other
action, `approval.approve` and `inbox.reply.send` included, is `TenantDenied`. Member sessions
cannot run the agent actions (no `ACTION_PERMISSIONS` entry). The agent's server-built keys
start `agent:`, which joins `SERVER_IDEMPOTENCY_PREFIXES`.

**G-2. Settings.** `agent_settings`, one row per tenant, holds `enabled` (default off), the
caps (G-4), quiet hours (G-5), the time zone, the per-tenant kill switch (`killed_at`,
`killed_by`, `kill_note`), `revision`, `updated_by` and `updated_at`. A tenant without a row
reads as the defaults with the agent off. Owners change settings with `agent.settings.update`
(permission `agents`, owners only) under compare-and-set on `revision` (409 `stale_revision`
with `currentRevision`).

**G-3. Kill switches.** The agent may draft only while all of these hold:
- the global switch (`agent_global_switch`, one row, written only by the service role) is not
  killed;
- the tenant's row has `enabled = true`;
- the tenant's kill switch is not engaged (`killed_at` null).
`agent.kill` engages the tenant switch (permission `inbox.drafts`, so staff can stop it too);
`agent.resume` clears it (permission `agents`, owners only). The draft action locks the
tenant's settings row `FOR UPDATE`, and takes a shared transaction advisory lock for the global
switch, before it checks them. A tenant kill writes that row and a global flip takes the
advisory lock exclusively, so a kill that commits stops every draft that commits after it: no
new draft appears once `kill` has answered. A draft already committed stays a draft; it still
needs an owner's approval to send.

**G-4. Caps.** In the draft action's transaction, after the locks of G-3:
- `maxDraftsPerDay` (1..200, default 10): agent drafts in the tenant in the 24 hours before now;
- `maxDraftsPerContact` (1..10, default 1) in `contactWindowHours` (1..2160, default 168):
  agent drafts for that customer in that window;
- one agent draft per inquiry, ever (a unique index backs it).
Because every draft for a tenant holds the settings row lock while it counts and inserts,
concurrent runs cannot exceed a cap. The draft reads its time after the locks. The counts have
no upper time bound: a run whose clock is behind another's still counts a draft that committed
with a later time.

**G-5. Quiet hours.** `quietStartMinute` and `quietEndMinute` (0..1439, local minutes past
midnight in `timeZone`, defaults 21:00 and 08:00) name a window in which the agent drafts
nothing. Equal values mean no quiet hours. A window may cross midnight. Local time comes from
the injected clock and the IANA zone, never the host's zone. The draft action reads that clock
after its locks (G-3), so a wait on them counts toward quiet hours.

**G-6. Agent actions.** All run through the shared dispatcher as the agent principal:
- `agent.run.start` `{runId, requestedBy}`: checks G-3 and G-5 and inserts the run, `running`,
  or `stopped` with its `stopReason` when the agent may not draft now.
- `agent.followup.skip` `{followupId, runId, intakeItemId, contactId, reason}`: records a
  decision not to draft, with a reason from the pre-check (G-8).
- `agent.followup.draft` `{followupId, runId, intakeItemId, contactId, replyId, approvalId,
  subject, body}`: locks (G-3), re-checks everything (G-3, G-4, G-5, G-8), then either inserts
  the reply (`draft`, `drafted_by` = the agent), the proposal (`inbox.reply.send`, target the
  reply, payload `{replyId}`, `requested_by` = the agent, default expiry 7 days, summary
  `Send the follow-up "<subject>"`) and a `drafted` decision, or records a `skipped` decision
  with the reason. It never writes `message.send_requested`.
- `agent.run.finish` `{runId, stopReason}`: closes the run, `completed` or `stopped`, with its
  counts taken from its decisions.
Keys are `agent:<step>:<runId>[:<intakeItemId>]`, and every ID derives from them, so a retried
run replays the steps that committed and continues with the rest. A run whose step failed for
an inquiry (a lock timeout, a lost connection) is not finished: it stays `running`, the error
reaches the caller, and a retry with the same key continues it once its task can be claimed again
(G-29). A stop reason ends the run either way.

**G-7. Candidates.** An inquiry is a website request (`intake_items`) with a customer
(`new_contact` or `linked`), created between `lookbackDays` (1..90, default 14) and `waitHours`
(1..720, default 24) before now, that is the customer's latest request, has no agent draft yet,
and after which no reply to that customer (any status but `discarded`) was drafted. Inquiries
no run has decided come first, then those decided longest ago, oldest request first within
each, so inquiries skipped for lasting reasons cannot take every run's batch. At most
`maxCandidatesPerRun` (injected config) per run, counting what a resumed run already decided;
a resumed run leaves out what it decided. A run records its limit when it starts
(`agent_runs.max_decisions`) and keeps it when resumed. Each decision locks the run's row and is
refused once the run holds that many, so calls that resume one run at the same time cannot
together decide more.

**G-8. Skips.** A candidate is skipped, with its reason recorded, when the customer has no
real email (`no_email`), the email is suppressed (`suppressed`), email consent is `denied`
(`consent_denied`), the customer reached the per-customer cap (`contact_cap`), a reply was
drafted since the request (`answered`), or the customer has made a newer request since
(`superseded`; that request is the candidate now, G-7). The run checks these before calling the model, so a
skipped customer's details are never sent to it; the draft action checks them again under its
locks. A model error or an answer that fails validation is `model_error` and
`model_invalid`. Reasons that apply to the whole tenant (`global_killed`, `disabled`,
`tenant_killed`, `quiet_hours`, `daily_cap`) end the run with that `stopReason`.

**G-9. The model port.** `FollowUpModel.draft(prompt)` gets the company facts (`business-profile.md`
BP-21: name, description, services, time zone, hours, tone and policies, each a value or
`not known`), the customer's
name, the request time, the visitor's notes and the booking (start, end and zone) and
returns `{subject, body}`; nothing else about the tenant or other customers. The answer is
trimmed and must fit the reply limits (subject one line 1..200, body 1..5000). Tests and the
cloud use `createFakeFollowUpModel`, which is deterministic; no real model or key is wired.

**G-10. Records.** `agent_runs` (one row per run: requester, start, finish, status, stop
reason, counts) and `agent_followups` (one row per decision: run, inquiry, customer, outcome,
reason, reply, approval, time) are append-only for the runtime role apart from closing a run.
A run moves once from `running` to `completed` or `stopped`, and a closed run never changes
(`agent_runs_guard`, for every role).
Both have `tenant_id`, forced RLS with the tenant policy, and the catalog two-tenant denial
test.

**G-11. Reads and routes.** Under `/v1/agents/followup`:
- `GET /` (permission `inbox.drafts`): settings, `revision`, `killed`, `globalKilled`,
  `canDraft` and the reason it cannot.
- `PUT /settings` (`agents`), `POST /kill` (`inbox.drafts`), `POST /resume` (`agents`); each
  takes `Idempotency-Key`.
- `POST /runs` (`agents`): runs the agent once now for the caller's tenant, when the server has
  a model configured (404 otherwise).
- `GET /runs` (`inbox.drafts`): newest first, keyset cursor; `GET /runs/:id` with its decisions.
MCP offers the status, the runs and `stop_followup_agent`; no tool changes settings, resumes or
runs the agent.

**G-12. Approval stays human.** An agent draft is approved with the Inbox approve route or the
approvals route by an owner, who becomes the send's actor (A-6, A-7). Staff cannot approve. The
delivery worker then re-checks the approval, consent and suppression as for every reply (D-6).

**G-13. Scheduled runs.** Off unless the deploy sets `FOLLOWUP_AGENT=on`, and on Vercel only
when the build sets `FOLLOWUP_CRON_SCHEDULE`. `GET /cron/followup` (its own Vercel function in the workers Vercel project, not the API's,
`Authorization: Bearer <CRON_SECRET>`, 404 without a secret, 401 before any work, 200 without
work while off) and `pnpm followup:worker` (a Node loop every `FOLLOWUP_INTERVAL_MS`) share
one runner:
- Time is cut into slots of `FOLLOWUP_SLOT_MINUTES`. A tenant gets one run per slot, keyed
  `schedule:<slot start>` (G-6), so a repeated call in the slot continues an unfinished run
  that no worker has (G-29) and skips a finished one.
- The service role reads which tenants are due: none while the global switch is off;
  otherwise tenants with the agent enabled, not killed and outside quiet hours, least recently
  run first. Every switch and cap is still re-checked under the draft action's locks
  (G-3..G-5), and the run itself goes through the agent principal under RLS (G-1).
- A run starts no tenant whose worst case (`FOLLOWUP_MAX_CANDIDATES` inquiries, each waiting at
  most `FOLLOWUP_MODEL_TIMEOUT_MS` for the model) could outlast `FOLLOWUP_RUN_BUDGET_MS`; the
  rest wait for the next call. A model answer later than the timeout is dropped, and that
  inquiry is skipped as `model_error` for this run.
- A tenant whose run fails, or leaves an inquiry undecided (G-6), is reported, counted in
  `errors` and left due; the run goes on with the next tenant.
- A call whose run finished with no failed job writes a heartbeat for the `followup` runner (and `templated`
  when the templated agent is on) to `runner_heartbeats`, stating how long it counts: twice the slot, or twice the
  worker's interval when that is longer. The plan page reads it to say whether a feature is running (plans.md
  PL-26). The write is capped at 2 s, never throws and happens at most once a minute; a deploy with the agent off
  writes none.
- No real model provider is wired: `FOLLOWUP_MODEL` accepts only `fake`, and only against
  loopback databases. `pnpm followup:global-switch on|off` flips the global switch (G-3).

**G-14. Agent kinds.** `agent_kind` is one of `inquiry_followup` (M6), `appointment_reminder`,
`review_request`, `document_intake` and `voice_receptionist` (`voice-receptionist.md`; its
runs are call sessions, V-4, on the `personal_data` lane); a new kind needs a revision of this
file. It keys:
- settings: `agent_settings` gains `agent_kind` (default `inquiry_followup`, so existing rows
  keep their meaning) and the key `(tenant_id, agent_kind)`. Its kind-specific settings sit in
  `config` (JSONB), validated by `agentKindConfigSchemas[kind]` in `packages/contracts`;
  unknown keys are `ValidationFailed`. Each kind is off by default, and a missing row reads as
  that kind's defaults with the kind off. Each kind has its own kill switch on its row (G-3),
  and the one global switch stops every kind;
- runs: the `agent_runs_agent` check covers the five kinds; new kinds record their decisions
  in `agent_decisions` (`tenant_id, id, run_id, agent_kind, subject_type, subject_id,
  contact_id, outcome, reason, message_id, approval_id, created_at`), append-only, forced RLS,
  in the catalog two-tenant test. `agent_followups` does not change;
- actors: each kind has its own principal, `derivedId(tenantId, "<kind>-agent", "actor")`,
  except that `inquiry_followup` keeps G-1's `followup-agent` ID. Its `authorize` admits only
  its own kind's actions and `agent.cost.warn` for its own kind (G-15); an `appointment_reminder` actor running an `inquiry_followup` or
  `document_intake` action is `TenantDenied`. Keys are `agent:<kind>:<step>:<runId>[:...]`,
  which cannot collide with G-6's `agent:<step>:` keys.
Settings, kill and resume for a new kind use `/v1/agents/:agentKind` with G-11's routes and
permissions; `/v1/agents/followup` stays as it is. G-3's locks, G-5's quiet hours and G-10's
run guard apply to every kind, each on its own settings row.

**G-15. Usage and a daily cost cap per kind.** Every model call writes one `agent_model_calls`
row (`tenant_id, id, call_key, run_id, agent_kind, subject_id, lane, model, input_tokens,
output_tokens, cost_micros, provider_request_id, outcome, created_at`), forced RLS, with
`UNIQUE (tenant_id, call_key)` so a replay writes nothing twice. `run_id` and `subject_id` are
null for calls outside a run. `call_key` is `agent:<kind>:model:<runId>:<subjectId>:<n>` in a run,
`agent:<kind>:suggestion:<idempotencyKey>:<n>` for a G-19 suggestion and
`voice:<CallSid>:model:<n>` for the receptionist (`voice-receptionist.md` V-12). `<n>` counts the
calls already made for that subject, from 0, so a retry is a new row (G-22). A suggestion key asks
once: a second request with it is refused (`Conflict` `suggestion_used`) before any cap is read. It is append-only
apart from one move of `outcome` from `started` to `ok`, `error` or `invalid`.
`cost_micros` is USD millionths from the injected price table (`modelPrices`); the server
refuses to start when a configured lane's model has no price. `agent_runs` gains `model`,
`input_tokens`, `output_tokens` and `cost_micros`, summed from its calls when the run closes.
Each kind's settings hold `maxCostMicrosPerDay` (0..100000000, default 1000000):
- before a model call, under the settings lock, the run adds the kind's cost in the 24 hours
  before now to the call's worst case: the complete provider request (G-17 `requestBytes`, one
  token per byte), 256 tokens for the framing the provider adds itself, and `maxOutputTokens`,
  priced. Above the cap
  the run ends `stopped` with `stopReason` `cost_cap` and the call is not made. Otherwise it
  inserts the call's row as `started` at the worst case, so concurrent runs count it, and after
  the call records the reported usage; a call that fails or is aborted (G-17) with no reported
  usage keeps its worst case;
- `agent_model_calls` rows are plain table writes in the caller's own transactions (no outbox
  event). The call that first takes that 24-hour cost to 80% or more of the cap, by its worst case
  or by a bill above it once stored, then commits the
  direct action `agent.cost.warn` through the dispatcher, keyed
  `agent:<kind>:cost-warn:<localDate>`, whose one outbox event is `agent.cost_warning`; a
  template suggestion (G-19) that crosses the line commits it the same way. G-11's
  status read shows `costSpentMicros`, `costCapMicros` and `costWarning`.
Templated kinds make no calls at run time; their only cost is wording suggestions (G-19). Model cost is recorded and capped, not
charged to the wallet (Known limits). The company budget of G-22 holds above every kind's cap.

**G-16. Stalled runs.** The scheduler (G-13) closes a run that is still `running` when
`started_at` is more than `AGENT_STALL_AFTER_MS` before now and no worker holds the lease of its task
(G-29): `agent.run.stall {runId}`, key
`agent:<kind>:stall:<runId>`, sets `stopped` with `stopReason` `stalled` and counts from the
decisions that committed. Config refuses a value no larger than the run's worst case
(`FOLLOWUP_MAX_CANDIDATES` times `FOLLOWUP_MODEL_TIMEOUT_MS`, plus `FOLLOWUP_RUN_BUDGET_MS`).
Each decision locks the run row (G-7) and is refused with `Conflict` `run_closed` once the run
is closed, so a late step of a stalled run writes nothing. A worker that claims the run after the sweep
listed it keeps it: the close is refused with `Conflict` `lease_active`. A retry with the stalled run's key
replays the closed run; undecided candidates go to the next run. The stop reasons `cost_cap`
and `stalled` join the `agent_runs_stop_reason` check, and since revision 5 `company_budget` (G-22).

**G-17. The model port takes an abort signal and returns usage.** The shared port is
`TextModel.complete({system, input, schema, maxOutputTokens}, signal)`, which returns
`{output, usage: {inputTokens, outputTokens}, model, providerRequestId?}`. `system` is fixed
text owned by the kind; tenant data goes only in `input`, as JSON. `requestBytes(request)` returns
the size of the exact body the adapter would send for that request, schema text and wrapping
included; `complete` and `requestBytes` build it with the same code, so they cannot differ.
`FollowUpModel.draft(prompt, signal)` wraps the port and keeps G-9's inputs and limits. The runner passes a signal that aborts at
`FOLLOWUP_MODEL_TIMEOUT_MS` by the injected timer, and on G-3 kills: the adapter stops its HTTP
request, and the decision is `model_error`, recorded within the timeout. `output` must pass
`schema`, or the decision is `model_invalid`. An answer with a readable `usage` but no usable text
returns `output` null with that usage, so the call settles at its bill. The fakes take the signal, honour an abort, and
report fixed token counts, so tests see usage without a network.

**G-18. Real model adapters per lane.** Two lanes, each with its own adapter behind G-17:
- `personal_data`: `createCerebrasModel` (Cerebras, prepaid). It serves every kind whose input
  may hold a customer's personal data: `inquiry_followup`, `document_intake` and
  `voice_receptionist`;
- `no_personal_data`: `createDeepSeekModel` (DeepSeek Flash). It serves only callers whose
  input holds no customer data, such as G-19's template wording suggestion.
Each kind declares its lane in code (`AGENT_KIND_LANES`), and `modelForLane("personal_data")`
can return only the Cerebras adapter or a fake: a deploy that points a personal-data kind at
DeepSeek fails at start. No adapter reads the personal Gemini key, and no lane takes images.
Config becomes `AGENT_MODEL_PERSONAL_DATA` (`fake` or `cerebras`) and
`AGENT_MODEL_NO_PERSONAL_DATA` (`fake` or `deepseek`), each real value with its key from the
deploy's secret store. `FOLLOWUP_MODEL` stays accepted as another name for
`AGENT_MODEL_PERSONAL_DATA`, and `fake` stays loopback only (G-13). Tests use recorded HTTP
fixtures and never call a vendor.

**G-19. Templated kinds call no model.** `appointment_reminder` and `review_request` send text
rendered from an approved template revision and never call a model at run time:
- `message_templates (tenant_id, id, agent_kind, current_revision)` and
  `message_template_revisions (tenant_id, id uuid, template_id, revision, channel, purpose,
  subject, body, variables, timing_hours, content_digest, standing_approval_id, created_by,
  created_at)`, `UNIQUE (tenant_id, template_id, revision)`, forced RLS, two-tenant test. `template.revision.create` (permission `agents`)
  writes a revision; nothing edits one. A body may use only its kind's variables
  (`{customer_first_name}`, `{business_name}`, `{booking_start_local}` for both,
  `{booking_link}` for reminders, `{review_link}` for review requests); any other placeholder
  is `ValidationFailed`. Values are inserted as plain text. The queue action records every
  value it rendered, `{business_name}` included, so a later profile edit (`business-profile.md`
  BP-9) cannot change what the approval check compares.
- Sends run only under A-15's standing approval of the current revision; without it the
  decision is skipped `template_not_approved`. Each send is the kind's direct action
  (`agent.reminder.queue` or `agent.review.queue`), which writes `message.send_requested`
  (`delivery.md` D-1) with the rendered content, so D-5, D-6 and D-9 still run at delivery.
- `appointment_reminder`: a `confirmed` booking with a customer (`booking-customer.md` or its
  intake item) whose start lies within `timing_hours` (1..168, default 24) after now; purpose
  `transactional`; one reminder per booking ever (unique index on `agent_decisions`), at most
  `maxSendsPerDay` (1..500, default 200).
- Skips: `no_address`, `suppressed`, `consent_denied`, `consent_missing` (an SMS needs a
  `granted` grant, D-6), `template_not_approved`. Quiet hours and the daily cap end the run
  (G-5, G-8).
- An owner may ask for a suggested wording (`POST /v1/agents/:agentKind/template-suggestion`,
  permission `agents`). Its input is the company facts (`business-profile.md` BP-21), the kind and the variable list, never
  customer data, on the `no_personal_data` lane (G-18). The facts are the owner's own prose; the
  Settings form asks owners to keep customer details out of them (a known limit of
  `business-profile.md`). Each suggestion is one model call
  under G-15: it writes an `agent_model_calls` row (the requested kind, no `run_id`, key
  `agent:<kind>:suggestion:<idempotencyKey>:<n>`) and counts against that kind's
  `maxCostMicrosPerDay`, so a templated kind's cap is not zero once suggestions are used. At the
  cap it is refused with `Conflict` `cost_cap` before any provider call, and above the company
  budget with `company_budget` (G-22). Apart from that row, the kind's default settings row when it
  has none and, when it crosses 80%, G-15's `agent.cost.warn` (which the server dispatches as the
  kind's principal, not as the owner), it writes nothing.

**G-20. Review requests need marketing consent.** `review_request` sends with purpose
`marketing` and only to a customer whose consent for the channel is `granted`. Contact consent
has no purpose column (`crm.md` C-9), and every grant recorded today comes from a
`marketing_updates` box (`public-intake.md` P-8), so a `granted` channel stands for
`marketing_updates` consent, with one exception: a grant whose source starts with
`twilio-voice:` (`twilio.md` T-12) was given for one booking-link text and never counts. A
missing or voice-sourced grant is skipped `consent_missing` before anything is queued, and
`delivery.md` D-6 refuses the same grant again at delivery. A test proves that a contact whose
only grant came from pressing 1 gets no review request at queue time and, if one is forced into
the outbox, none at delivery. Candidates are `confirmed` bookings with a customer
whose outcome the owner or staff marked `completed` (`booking.md` B-37..B-47; a `no_show`, `cancelled` or unmarked booking is
never asked, and a request already queued for one is blocked at delivery, `delivery.md` D-6) and whose end is at least `timing_hours` (1..720, default 24) and at most `lookbackDays` (1..30,
default 7) before now. Caps: one request per customer in `contactWindowDays` (1..730, default
180), at most `maxSendsPerDay` (1..100, default 20). Every eligible customer gets the same
request: the kind has no setting, variable or step that asks about satisfaction or filters by
sentiment first. The review link is `config.reviewUrl` (an `https` URL the owner sets); without
it the kind cannot be enabled (`ValidationFailed`).

**G-21. Document intake treats documents as data.** Specified, not enabled: `document-intake.md`
keeps any model out of its extraction path, so its first slice uses no agent. This rule applies
once a revision of `document-intake.md` adds a model step (for `knowledge` documents) and names
the action this kind's principal runs before a job reaches `review`; until then the kind cannot
be turned on (`Conflict` `kind_not_available`). Then `document_intake` turns a document that
`document-intake.md` has extracted into a proposed field diff. The document's text goes to the
`personal_data` lane only in `input`, marked as document content; the fixed `system` text says
it is data. The model has no tools; its output must pass the kind's diff schema (allowed
targets and fields only), or the decision is `model_invalid`. The kind's principal may only
record a proposal: the diff goes to the owner as one approval under `document-intake.md`, and
nothing is applied before an owner approves it. Text in a document that asks for anything else
(send, delete, change settings) cannot cause another action, because no such action is
admitted. Caps: `maxDocumentsPerDay` (1..500, default 50), `maxPagesPerDocument` (1..50,
the `document-intake.md` DL-8 limit, default 20; a longer document is skipped `too_long`), and G-15's cost cap.

**G-22. One model budget per company.** A company (tenant) has one budget for model calls that all
its agents share. It holds above the per-kind caps of G-15: a call must fit both.
- Unit and window: USD millionths (`cost_micros`), spent in the 24 hours before now. The window
  rolls; it does not restart at midnight. Now is the injected clock, read after the locks below. The
  sum has no upper time bound, as in G-4.
- What counts: every `agent_model_calls` row of the tenant, whatever its kind, lane, run or outcome,
  and the model cost of browser task steps, settled and reserved. `browser-tasks.md` BT-9 sets a
  step's upper bound and how it reserves, in its own admission but under the same first two locks and
  against the same total. A new caller of a model, in or out of a run, reserves in one of these two ways or it may not call:
  `voice_receptionist` cannot be turned on (`Conflict` `kind_not_available`) until V-4, V-6 and V-12
  reserve every call and say what the caller hears when one is refused. Image jobs (`image-port.md`
  IM-7) are not agent model calls: each is held against the wallet before the vendor call, and they do
  not count here.
- The amount follows the plan standing (`plans.md` PL-27), read at every reservation, so an upgrade,
  a downgrade, a lapse or the end of a grant decides the next call. The table is
  `COMPANY_DAILY_BUDGET_CENTS` in `packages/contracts`:

  | Standing | USD cents in 24 hours |
  |---|---|
  | Free (`free_tier`, also after its paid plan lapsed) | 5 |
  | Solo | 100 |
  | Studio | 100 |
  | Pro | 300 |
  | Active grant (a tester's gives way to a plan in force, PL-29) | the granted plan's amount |
  | Comped (no plan, not free) | 300 |
  | Read-only (PL-8) | 0 |

  Each plan's amount is its PL-1 agent daily model cap, so no plan can spend more than one agent
  kind could before this rule. A comped tenant gets Pro's amount, because it has no plan to read
  one from and must still have a ceiling. No member sets the budget: an owner can only lower one
  kind's cap (G-15). An operator raises a Free, Solo or Studio company with a plan grant (PL-24). 300
  cents is the most any company gets, whatever its kinds' caps say; more needs a new revision of this
  table. After a downgrade the spend already made still counts, so a company above its new budget
  makes no call until enough of it leaves the window.
- Reservation: in one transaction, the call's worst case (G-15) is added to the company's spend.
  Above the budget no call row is written and the call is not made. Otherwise its row is inserted as
  `started` at the worst case, so every other kind counts it at once.
- One lock order for every reservation: the plan lock (shared, PL-27), the company budget lock (an
  exclusive transaction advisory lock per tenant), the tenant stop's lock (shared, G-28), the kind's
  settings row, the run row; then the clock is read. A caller that writes the settings row first
  (G-19's suggestion) takes the first three locks before that write. Settling a call takes none of the
  first four.
- After the call: the reported usage replaces the worst case. A failed, aborted or timed-out call,
  one with no usable usage, one whose worker died or lost its run and one whose run was closed meanwhile keep the
  worst case for the whole window, because the provider may still bill them. Every retry is a new
  call with its own reservation.
- A call never costs more than it reserved, unless the provider reports a higher bill. That call
  settles at the whole bill, never cut to the reservation: the total then includes the excess, the
  next reservation counts it, and the server reports an error, because a price or the size rule is
  wrong. That holds for a call whose run was closed, or whose worker lost it (G-29), meanwhile too; a closed
  run's own totals do not change. Apart from a budget that falls (a downgrade, a lapse, the end of a grant), such a bill is
  the only way the recorded total can pass the budget.
- Assumption: the provider enforces `maxOutputTokens`, so it neither writes nor bills more output
  tokens than that, reasoning included. Each adapter sends it as the provider's own output limit
  (G-18). Nothing here can stop a provider that ignores it; the bill is recorded and reported as above.
- Refusal: when both refuse, the kind's cap decides the reason (`cost_cap`). When only the budget
  refuses, a follow-up run ends `stopped` with `stopReason` `company_budget`, and one that starts
  with nothing left is recorded `stopped` with the same reason. A wording suggestion is refused with
  `Conflict` `company_budget`. A browser run stops with `company_budget`. The runs of templated
  kinds (reminders, review requests) make no model call, so the budget never stops them.
- Reading it: the status reads of G-11 and G-14 add `companyBudget: {spentMicros, capMicros, warning}`,
  the same for every kind; `warning` is true from 80%. `blockedBy` can be `company_budget`, except
  for a templated kind, which neither limit blocks. The key and the reason are new to a strict response schema, so the dashboard that reads them deploys
  before the API that sends them (`plans.md` PL-22). The plan page shows either limit as `no_budget`
  (PL-26).

**G-23. Seats and their principals.** `SEAT_CATALOG` (`packages/contracts/src/agent-tasks.ts`) names
the six seats of `docs/direction.md` section 3. Each entry holds the agent kinds that sit in the
seat, every action the seat's own principal may run, and its model lane (G-18):

| Seat | Kinds | Actions of its principal | Lane |
|---|---|---|---|
| `chief_of_staff` | none | queue, cancel | `personal_data` |
| `assistant` | `inquiry_followup`, `document_intake` | queue, cancel, claim, expire, complete, fail, wait, settle | `personal_data` |
| `sales` | none | none | `personal_data` |
| `front_desk` | `appointment_reminder`, `review_request`, `voice_receptionist` | none | `personal_data` |
| `marketer` | none | none | `no_personal_data` |
| `bookkeeper` | none | none | `personal_data` |

A kind sits in exactly one seat, on that seat's lane. The principal is
`seatActorId(tenantId, seat) = derivedId(tenantId, "<seat>-seat", "actor")`: no member, no
permission, and `TenantDenied` for every action its entry does not name, `approval.approve` and
every send included. It gains nothing from the kinds in its seat: they keep their own principals
and actions (G-1, G-14). Members, tokens and kind principals cannot run a task action. A new action
or task type for a seat needs a revision of this file.

**G-24. The task record.** `agent_tasks (tenant_id, id, seat, task_type, input, status,
requested_by, on_behalf_of, attempts, next_attempt_at, lease_token, lease_expires_at, approval_id,
failure_counts, last_failure, result, created_at, updated_at, finished_at)`, forced RLS, two-tenant
test. `input` and `result` hold record IDs, counts, flags and fixed words, never a customer's text:
`TASK_CATALOG` gives each type its own strict schema for both, and `complete` refuses any other result.
The worker reads the records again when it works. Every change runs on the one action path as
`agent.task.*`, so it writes one action and one event; the tenant stop (G-28) cancels in bulk inside its
own action, whose result counts the tasks. The service role may only read the table, to
find due work across tenants (`openTaskSteps`): it takes steps in turn from each tenant and leaves out
claims that the global switch or a read-only plan would refuse, so one backlog never hides the rest.
The states:

| From | To | Step |
|---|---|---|
| (new) | `queued` | `queue`, by the seat that `TASK_CATALOG` names for the type |
| `queued` | `claimed` | `claim`, when `next_attempt_at` has come |
| `claimed` | `done` | `complete` |
| `claimed` | `waiting_approval` | `wait`, naming a proposal of this seat or of a kind in it |
| `claimed` | `queued` or `failed` | `fail` or `expire`, by G-26 |
| `waiting_approval` | `done` or `cancelled` | `settle`: done when the approval was executed; cancelled when it was rejected, revoked, or ran out unused |
| `queued`, `claimed` | `cancelled` | `cancel`, by the seat that queued it, or the tenant stop (G-28) |

`done`, `failed` and `cancelled` are final. The trigger `agent_tasks_guard` refuses every other move,
for every role. A waiting task closes only from the state of its approval record, never from what the
caller says, and one approval answers one task. The trigger checks the move, not the approval: only the
`settle` handler reads that, under a lock. An action that names an approval as its reference counts as its
execution, so every `agent.task.*` command that names one is refused.

**G-25. Claims, leases and completion.** `claim` locks the row, so of many workers one wins and the
others get 409 `task_not_claimable`. It adds one attempt and stores a new lease token and the lease's
end (1 second to 1 hour). `complete`, `fail` and `wait` need that token and are refused with 409
`lease_lost` from the instant the lease ends, swept or not: a late worker never writes over the next
one. A lease cannot be extended. Work outside the database must therefore carry its own idempotency
key, because a task whose lease ended is worked again. `expire` names the attempt it saw and is
refused with 409 `lease_active` before the lease ends. Each step's key is made of the task and the
attempt, so a repeated `complete` replays its first answer and writes nothing, even after the lease
ended; the same key with another result is `IdempotencyConflict`. While the global switch (G-3) is on, nothing
can be claimed (409 `global_killed`); work already claimed may still close. On a read-only plan
(`plans.md` PL-8) nothing is queued or claimed, and everything open may still close.

**G-26. Failures and retries.** Each failure type is counted by itself on the task. The task fails for
good when one type has happened `Most` times; until then it returns to `queued` and waits
`First wait` × 2^(n-1) after the n-th failure of that type, at most 6 hours:

| Type | Means | Most | First wait |
|---|---|---|---|
| `lease_expired` | the worker died or was too slow; only `expire` records it | 3 | none |
| `worker_error` | an error inside our own code or database | 5 | 30 seconds |
| `model_error` | the model did not answer, or timed out (G-17) | 5 | 1 minute |
| `model_invalid` | the answer failed its schema | 2 | none |
| `limit_reached` | a cap, a budget or quiet hours refused the work | 8 | 1 hour |
| `input_gone` | the record it is about is gone or closed | 1 | |
| `refused` | a rule or a switch forbids the work | 1 | |

**G-27. Delegation between seats.** One seat may queue work for another only for a type whose
`TASK_CATALOG` entry says so: today `booking_reply` and `order_reply`, from the chief of staff to the
assistant (ADR 0004). The input names records of the same tenant (a contact, and at least one of an
intake item and a booking, or a connection and an order number), and `on_behalf_of` is required and names the member who
asked, who must be an active member. A task gives its worker no permission: a reply it drafts is a proposal under
`approvals.md`, only an owner approves and sends it, and no agent approves, its own work or
another's. A worker cannot delegate further.

No entry point may queue an `order_reply` yet. Its input keeps the shop's order number, and the erasure
that Shopify asks for (`connections.md` C-34) does not reach `agent_tasks`. Whoever queues the first one
extends that erasure first, with a migration.

**G-28. The tenant stop.** `agent.tenant.stop` (permission `inbox.drafts`, so owners and staff) stops
every agent of the tenant with one action: `agent_stops` holds `stopped`, a `revision`, who, when and
why. The stop takes one advisory lock per tenant exclusive; every step that queues agent work, starts a
run or reserves a model call (G-22), and the delivery worker's last check (`delivery.md` D-12), takes the
same lock shared. So each piece of work is wholly before the stop or refused by it. In its own
transaction the stop:
- cancels every `queued` and `claimed` task, and closes a follow-up run with its task (G-29); the worker
  that held one is refused `lease_lost`;
- holds every agent-requested message whose delivery has no final outcome, delivered to the worker or
  not yet, leased ones included: one row in `agent_send_holds` each. A message is agent-requested when
  a kind or seat principal ran the action that queued it, or drafted the Inbox reply an owner approved.
  The copy that Inbox makes when the customer's address changed holds the agent's words, so it counts too.

A task that waits for an approval stays as it is; its proposal can be approved after the resume.

Until an owner resumes, queueing and claiming a task, sending an agent's draft and asking for a template
suggestion (G-19) are refused with 409 `agents_stopped`.
Every kind reads as stopped (`tenant_killed`): a run that asks to start is recorded stopped, a run under
way ends at its next step, and neither pays for a model call, drafts or queues anything. A run's model
call reserved before the stop is aborted within seconds and its answer is not used. A member's own
messages and booking notices are not agent work and still go out. A second stop keeps the first one's
who, when and why, and sweeps again.

An owner's approval of an agent's draft is refused before it is written, so the request stays open. Only
when the stop commits in the instant between the approval and its send is the approval saved although
the send is refused. It sends nothing by itself. After the resume the same owner approves once more, and
only then the reply goes out. Once that approval has expired (`approvals.md` A-5), the approvals list
refuses it and an approval in the Inbox is a new one (`inbox-home.md` I-6).

Moving a request to a customer's new address (`approvals.md` A-16) sends nothing. The approvals list
refuses the approval before it would move the request; the Inbox may still move it. The moved request is
for the same agent's draft, so approving it is refused until the resume.

A send can no longer be stopped from the instant the transaction that records its attempt commits
(D-12); that is always before the provider is called. A stop that commits first prevents the call, also
for a send a worker had already leased. A send past that point is held too, as `uncertain`. While its
outcome is unknown it is only looked up, never sent again, and it ends as sent, as blocked
`agents_stopped`, or as D-8's `outcome_unknown`. When the provider itself answers that it did not take the
message, the message is an ordinary held one, or ends `provider_rejected`.

`agent.tenant.resume` (permission `agents`, owners only) names the `revision` the owner saw (409
`stale_revision`), so an older decision never lifts a newer stop. It releases nothing: cancelled tasks
stay cancelled, and each held message waits for its own decision, `agent.send.release` (permission
`approve`, owners only; 409 `agents_stopped` before the resume, `outcome_unknown` for an uncertain one,
`booking_over` for a reminder whose appointment was cancelled or has started) or `agent.send.discard`
(permission `inbox.drafts`; blocks it as `agents_stopped`). Both name the hold and not only the message:
`heldAt` is the time the member's screen showed, and when the message was released and held again since,
they are refused with 409 `hold_changed`. A new hold of a message is always later than the one before, also
when the clock did not move. A released message
passes every check of D-6 again, its approval included, and a later stop holds it again if it is not out.
On a read-only plan stop and discard still run.

Routes under `/v1/agents/stop`: `GET /` (state, and the held messages, newest first, at most 100 with
their full count), `POST /` with an optional `note`, `POST /resume` with `expectedRevision`,
`POST /sends/:messageId/release` and `POST /sends/:messageId/discard`, both with `heldAt`.

Deploy order: the migration `20261224080000_agent_tenant_stop.sql`, the dashboard, the workers, then the
API, and only then a button for the stop. The new worker reads the hold table before every send, so it
needs the migration. An older dashboard rejects an Inbox reply that ended `agents_stopped`. An older
worker does not know holds and sends a held message, so the API, which is what lets anyone stop, goes last,
after the last run of the old workers has ended (30 seconds on Vercel; restart a worker that runs
elsewhere). Nobody uses the stop until the last request of the old API has ended too (30 seconds after the
deploy): such a request does not know the stop and can still queue an agent's send just after it. If someone
did stop earlier, stop again after that, which sweeps again.

To roll back, roll back the API only and keep the migration, the dashboard and the workers, which keep
every held message held. The older API cannot resume a tenant or decide a held message, and it does not
refuse agent work of a stopped tenant. So first list the tenants that are stopped or have open holds. Let
their owners resume and decide, or turn off each kind with its own switch (G-3), which the older API obeys.

**G-29. A follow-up run is a task.** A run of the inquiry agent that `agent.run.start` leaves `running`
is one task of the assistant: type `inquiry_followup_run`, input `{runId}`, `on_behalf_of` the member who
asked, or null for a scheduled run. The seat queues, claims and closes it; the run's own steps still
run as the agent principal (G-1, G-6). A run that a switch, a cap or the plan closes or refuses at its
start did no work and has no task.
- The run is worked only under a claim of its task, so one worker has it at a time. The lease is one
  minute plus twice the longest its model calls may take, at most an hour. A caller with the same key
  meanwhile gets the run as it stands, `running`, and does not work it.
- Each step of the run (reserving a model call, settling it, a draft, a skip, the finish) checks the claim at the end of
  its own transaction, when it holds its locks, and is rolled back without it. A worker that is still alive after its lease ended, or after a stop cancelled its task, is
  refused `lease_lost`: it writes nothing more, asks the model nothing more and answers the run as it stands.
  Two writes are kept without the claim: a bill above what its call reserved, which is also reported (G-22), and
  the cost warning (G-15).
- When the worker dies, its lease ends. The next scheduled call (G-13), or a caller with the same key,
  then puts the task back in the queue, claims it and continues the same run after the decisions that
  committed. A scheduled call does this first, inside its own time budget, before it closes stalled runs
  (G-16) and starts new ones; its answer counts these runs as `resumed`. A model call that was out when the
  worker died or lost its lease keeps its worst case (G-22) and is not made again in this run, also when its
  answer comes late: that inquiry is skipped as `model_error`, and the next run takes it. Only a call whose late
  bill was above its reservation is settled, so the next worker may ask once more, as a new call with its own
  reservation.
- One claim decides at most as many inquiries as its own worker may (`FOLLOWUP_MAX_CANDIDATES`), also when
  the run was opened with more; then it finishes the run, and the rest wait for the next one.
- An error that leaves the run open fails the claim as `worker_error` (G-26), so the run is tried again
  after that type's wait, by the scheduler or by a caller with the same key. When the task has failed for
  good, that caller closes the run as `stalled`; otherwise G-16 does.
- When the run is closed, the task is `done` with the result `{status, drafted, skipped, stopReason}`. A
  closed run is never opened again: a claim of its task, for example after G-16 closed the run as
  `stalled`, only closes the task.
- A tenant stop closes the run in its own transaction, as `tenant_killed`, together with the task it
  cancels (G-28), so its worker writes nothing more, also when an owner resumes at once. When the claim
  itself is refused, the caller closes the run without work: `tenant_killed` for a tenant stop,
  `global_killed` for the global switch, `cost_cap` for a read-only plan. The scheduler leaves a task it
  may not claim for later and does not count that as an error.

## Known limits (revision 1)

- `POST /runs` runs inside one HTTP request and its deadline. If the deadline fires mid-run the
  caller gets 503 and the run may stay `running` until its task is claimed again (G-29), by the
  scheduler or a retry with the same key, or the G-16 stall sweep closes it. Model calls abort at their deadline (G-17).
- A member who is removed between the start of a run and its task leaves an open run without a task. The
  G-16 stall sweep closes it.
- A member run checks `agents` in its own transaction just before the run, so a demotion that
  commits in that gap still lets one run start; its writes are limited to the agent actions.
- Every run that has room left after the undecided inquiries records a skip again for an
  inquiry that is still suppressed, without an address or capped.

## Known limits (revisions 4 and 5)

- Model cost is recorded and capped per kind (G-15) and per company (G-22) but not charged to the tenant's wallet:
  `delivery.md` D-11 has no model-call job kind. The plan includes model usage and Zero Sum
  pays the provider (`plans.md` PL-28).
- The worst case assumes that a token is at least one byte of the request and that the provider's
  own framing fits 256 tokens. A provider that breaks this shows as a bill above the reservation
  (G-22). A wrong entry in `modelPrices` does not show: the reservation and the recorded cost use
  the same table, so only the provider's invoice reveals it.
- The kinds share the budget first come, first served: a busy kind can use all of it. An owner
  keeps room for the others by lowering that kind's cap. No amount is held back per kind.
- The 80% warning of G-22 is a figure in the status read; only G-15's warning has an event.
- No vision lane is approved. No kind reads images, and any task that needs vision waits for a
  business-billed lane (`docs/integrations.md`, open question 2).
- Templated kinds queue only for `confirmed` bookings, and a review request only for one marked
  `completed` (`booking.md` B-43), rechecked at delivery. A reminder queued before a cancel or a
  no-show is not rechecked and can still be sent.
- G-20 reads a `granted` channel as `marketing_updates` consent. Once a second consent purpose
  exists, G-20 must check the purpose itself.
- A standing template approval expires within 30 days (`approvals.md` A-5); templated sends
  then skip `template_not_approved` until an owner approves the revision again.
- `document_intake` depends on `document-intake.md` for the document, the diff schema and its
  approval; G-21 is not built yet.

## Known limits (revision 6)

- Nothing works `booking_reply` or `order_reply` yet: the types, their inputs and their denials exist
  so the companion (ADR 0004) and the reply drafting can be built against them.
- An owner cannot see or cancel a task in the app yet, except as entries in the action log.
- `order_reply` checks its connection, not the order: orders live in the shop, and the worker reads
  the order when it drafts.
- The app has no button for the tenant stop yet; it runs through the API.
- The stop reaches the agents of this file. Outreach sequences (`outreach-sequencer.md`) and browser
  tasks keep their own switches. Drafts an outside assistant writes through MCP still wait for an owner's
  approval. The text back after a missed call still goes out: the voice webhook sends it and not an agent.
- A member's own reply that repeats an agent's draft to the same contact word for word counts as the
  agent's and is held too.
- Held messages are released one by one, in the order the owner chooses, and a released reminder can still
  reach the customer after the appointment has started if the delivery waits long enough.
- `agent.task.wait` takes a proposal by who asked for it, not by what it proposes. A worker that names
  the wrong proposal of its own seat waits for that one.

## First slice (revision 4)

G-14's migration (kinds on settings, runs and actors; `agent_decisions`; `agent_model_calls`),
G-17's port with the fakes, and G-18's Cerebras adapter behind
`AGENT_MODEL_PERSONAL_DATA=cerebras` with a recorded HTTP fixture. Acceptance test, under the
runtime role: a run whose model never answers records `model_error` within
`FOLLOWUP_MODEL_TIMEOUT_MS` through the abort signal; the next call's usage fills
`agent_model_calls` and the run's totals; with `maxCostMicrosPerDay` set just above that cost,
the next run stops with `cost_cap` before calling the model; a config that points
`inquiry_followup` at DeepSeek fails at start; and the existing `agents.test.ts` passes
unchanged.

## Tests

`packages/core/test/agents.test.ts` under the runtime role: never sends without an owner's
approval (no send event after a run; the delivery worker delivers nothing until an owner
approves; then exactly once), caps hold under concurrent runs, a kill stops new drafts
immediately (a draft racing a kill either commits before it or is refused), the global switch,
quiet hours across midnight in a zone, staff cannot approve and the agent principal cannot
approve or send, suppressed and consent-denied customers are skipped without a model call,
two-tenant isolation, replayed runs, a run's limit held across overlapping calls that resume
it, and the catalog isolation suite over the new tables.
`apps/api/test/followup-runner.test.ts` and `followup-worker.test.ts` cover G-13: the
environment, the cron route, one run per slot, the switches and quiet hours, the daily cap,
least-recently-run order, the budget, a failing tenant, and the worker entry point.
Revision 4 adds (`agent-kinds.test.ts`, `template-approvals.test.ts`, `agent-adapters.test.ts`): one kind's actor denied another kind's actions; each kind off by
default and killed on its own; the cost cap, the 80% warning once per local date and worst-case
recording; a stalled run closed and its late step refused `run_closed`; the lane guard at
start; templated sends refused before the grant, covered after it, and stopped by a new
revision (`approvals.md` A-15); a review request skipped `consent_missing` without a grant;
two-tenant isolation over the new tables. Revision 6 adds `agent-tasks.test.ts`: one winner of eight
concurrent claims; a task whose worker died is queued again and done once, with the fake model, and
the late worker is refused; a repeated completion writes nothing; every failure type's own retries;
a waiting task that follows its approval, a send committing as the approval runs out included;
cancelling; every seat denied every action outside its entry; two-tenant isolation and the database
guard. Revision 7 adds `agent-stop.test.ts`: the stop against a leased send, both orders of a stop racing
a dispatch, an unknown outcome looked up once and never resent, no release without a fresh decision, a
copied reply, a long hold after a failed attempt, and what is refused while stopped. Revision 8 adds
`followup-tasks.test.ts`: the run of a dead worker continued once with nothing drafted twice, one of two
callers with one key working it, an error tried again after its wait, the stops, and a stalled run. Not yet written, with G-21: a document whose text asks
for a send yielding only a diff proposal.
Revision 5 adds: the size and price of the complete request for each adapter, the budget of every
plan standing, and, with the shared reservation, concurrent kinds, retries, failed calls and a bill
above the estimate against one ceiling, a downgrade between two calls, and two tenants with
separate budgets.
