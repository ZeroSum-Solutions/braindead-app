# M3b: approval and source records

Status: contract for M3b (2026-10-20), revision 15 (2026-12-24). Revision 2 (review round 1):
A-2, A-6, A-7, A-14, F-5. Revision 3 (audit B1): F-4 limits `observedAt` to UTC years 0001
through 9999, the range CRM consent (crm.md C-9) and booking instants also apply. Records and
replays accept any stored UTC ISO instant, and a derived `fresh_until` or a clock outside the
range fails with `ValidationFailed`. Revision 4 (audit B3-01): A-6. Revision 5 (phase 2 specs):
adds A-15, a standing approval of one message template revision, for the templated agent kinds
(`agents.md` G-19, G-20). A-1..A-14 and F-1..F-8 are unchanged. A-15 is built (`template-approvals.test.ts`).
Revision 6 (2026-11-22, ZSB-41): adds A-16, an approved send binds the normalized destination
and the rendered subject and body as shown to the approver, and a change of address voids it.
A-11 reads gain the `send` view. A-1..A-15 are otherwise unchanged.
Revision 7 (2026-12-24, ZSB-25): `status=pending` in A-11 leaves out expired requests, and
A-17 adds what the approvals queue shows and counts. The rest is unchanged.
Revision 8 (2026-12-24, ZSB-29): A-17 names a seat as requester (`agents.md` G-23).
Revision 9 (2026-12-24, ZSB-73): A-16 names one exception, an order reply (`connections.md` C-33), and A-5 lists the
action that drafts one among those that can never be proposed.
Revision 10 (2026-12-24, ZSB-25): A-16's re-approve rule also covers an `approve` by approval
ID (A-6), so a send whose address changed comes back to the queue instead of staying approved
and unsent. A-11 says when a read takes the time.
Revision 11 (2026-12-24, ZSB-25): A-12 says which cards of the approvals queue may offer "Approve".
Revision 12 (2026-12-24, ZSB-73): A-16, nothing more is proposed about an order reply that is no longer a draft (`connections.md` C-34).
Revision 13 (2026-12-24, ZSB-30): A-7 refuses to run an action type that can never be approved,
however its row was written.
Revision 14 (2026-12-24, ZSB-25): two rules of A-16. A retry of `approveReply` never approves an address that no answer
has shown, and `inbox.reply.rebind` moves an approval only when the address differs from the one it names.
Revision 15 (2026-12-24, ZSB-38): adds A-18 to A-20, a push alert on an owner's phone when an approval waits.
Code follows this file; a change to a numbered rule needs a new revision of this file first.

Scope: two tenant records the rest of M3 builds on.

- **Approval record.** Someone (a staff member, an owner, later an agent) proposes one exact
  action; an owner approves or rejects it; the approved action then runs through the shared
  dispatcher bound to that record. M3c sends inbox replies only through it; M3d re-checks it
  before delivering an outbox event.
- **Source record.** Where a fact about a customer, deal, booking or calendar came from, and
  until when it counts as fresh. Readers that act on a fact (an agent, a delivery, a sync)
  require a fresh record instead of trusting whatever row is there.

Out of scope: how a screen looks (the dashboard's queue screen is in `apps/dashboard/README.md`;
the rules it needs are A-11, A-12, A-16 and A-17), multi-step or quorum approvals, automatic expiry jobs,
provider syncs (M5), standing approvals of anything but a message template revision (A-15).

## Evidence and decisions

- Plan (approved 2026-10-18): M3b "approval/action record and source/freshness record
  (tables, actions, RLS, tests)"; M3c "replies drafted, sent only after approval"; M3d
  "consent and approval re-checked at delivery"; M6 "one inquiry follow-up agent with
  approval, caps and kill switch".
- Shared dispatcher (`packages/core/src/actions/dispatch.ts`, README "Actions"): every
  command carries an approval reference; `resolveApproval` returns the full approved
  binding; the unique index `actions_tenant_approval` allows one committed action per
  approval ID. Until M3b every approval was a direct approval (the caller approving the
  command it submits). This file adds stored approvals beside it; the dispatcher is unchanged.
- Permission matrix (M2a): `ROLE_PERMISSIONS` in `packages/contracts/src/members.ts` and
  `ACTION_PERMISSIONS` in `packages/core/src/edge/session.ts`.
- Standing approval for reminder templates, decided 2026-10-22 (coordinator, standing
  approval): an owner approves a template revision once; every send from it still goes through
  the outbox with consent and suppression checks; any change to the template (wording,
  variables, channel, timing) creates a new revision that needs approval again, and the old
  approval no longer covers sends. A-15 writes this down; `agents.md` G-19 and G-20 use it.
- A-1..A-14 checked for A-15 (2026-10-22): A-7's one committed action per approval and A-10's
  `approvalForAction` both assume one approval covers one action. A-15 keeps both: the grant
  is the one action its approval runs, and each send is a separate direct action that A-10
  resolves to the standing approval through its payload. A-5's expiry range (at most 30 days)
  applies to standing approvals unchanged.
- `approvalForAction` today answers `direct` for every action with no `approval_reference`
  (`packages/core/src/approvals/records.ts:139`). Without A-15's change, a templated send would
  pass D-6 even after its template approval was revoked.

## Approval record

**A-1. Table.** `approvals` (migration `20261020100000_approvals.sql`) holds one proposed
action per row: `tenant_id`, `id`, `action_type`, `target_type`, `target_id`, `payload`
(JSONB), `summary` (1 to 500 characters), `requested_by`, `requested_at`, `expires_at`,
`status`, and the decision columns `decided_by`, `decided_at`, `decision_note`,
`revoked_by`, `revoked_at`, `revoke_note`. The proposed action is the dispatcher binding
without its actor: tenant, action type, target and payload. Tenant FK, forced RLS with the
tenant policy, two-tenant denial under the runtime role (catalog isolation suite).

**A-2. States.** `status` is one of `pending`, `approved`, `rejected`, `revoked`.
Allowed transitions: `pending -> approved`, `pending -> rejected`, `pending -> revoked`
(withdrawn) and `approved -> revoked`. `rejected` and `revoked` are final. CHECK constraints
tie each state to its columns: `pending` has no decision and no revocation; `approved` and
`rejected` have `decided_by` and `decided_at` and no revocation; `revoked` has `revoked_by`
and `revoked_at`, and keeps the decision it had (a withdrawn `pending` request has none, not
even a `decision_note`). No state but `revoked` has any revocation column, not even one of
them. The transition trigger lets the decision columns change only on `pending -> approved`
and `pending -> rejected`. `expires_at > requested_at` always.

**A-3. Standing.** Readers see `standing`, computed against the injected clock: `expired`
when the status is `pending` or `approved` and `now >= expires_at`, else the status. An
expired approval can no longer be decided or run. Expiry is never written by a job.

**A-4. Binding columns are immutable.** The runtime role may INSERT the request columns
and UPDATE only the decision and revocation columns (column grants). No role but the
service role can change what an approval approves.

**A-5. Request: `approval.request`.** Payload `{approvalId, action: {actionType, target:
{type, id}, payload}, summary, expiresInMinutes}`; target `{type: "approval", id:
approvalId}`. The edge mints `approvalId` from the idempotency key. `expiresInMinutes` is
1 to 43200 (30 days), default 10080 (7 days); the handler sets `expires_at = now +
expiresInMinutes` with the dispatcher's clock, so a replay rebuilds the same command. The
requester must be a member holding the action's request permission (A-9). The proposed
action type must be registered in `ACTION_PERMISSIONS`, must not be an `approval.*` or `site.*`
action, and must not be in `NEVER_APPROVED_ACTIONS` (`packages/core/src/approvals/policy.ts`: actions with
their own route, `inbox.order-reply.draft` among them); otherwise `ValidationFailed`. The target tenant is the caller's tenant. The handler
records `requested_by = actor`. Payloads are not validated against the proposed action's
schema here; the action's own handler validates them when the approval runs (A-7).

**A-6. Decide: `approval.approve` and `approval.reject`.** Payload `{approvalId, note?}`
(note 1 to 500 characters); target the approval. Only a member holding `approve` (owners)
may decide. The row is locked `FOR UPDATE`; it must be `pending` and unexpired, else
`Conflict` with reason `approval_not_pending` or `approval_expired`. Expiry and
`decided_at` use `now` read from the injected clock after the lock is granted; within one
dispatch a clock read is never earlier than a previous one (a clock that steps back is held
at the latest instant seen). The decision's action and outbox event are recorded at that
same instant. The decider is
recorded in `decided_by` and becomes the **executor**: the approved binding's actor is
`decided_by`. An owner may approve their own request.
Retry: when the caller is the recorded decider of an `approved` approval whose action has
not committed (its run failed), the edge `approve` call skips the decision, whatever key and
note it carries, returns the stored decision action, and goes to the run (A-7). Any other
`approve` of a decided approval is `approval_not_pending`.

**A-7. Run.** `approvedDispatch(deps, tenantId, actorId)` runs the stored action through the
same `createDispatcher` registry as direct writes, with:
- command = the stored action type, target (with tenant) and payload, approval reference
  `{tenantId, id: approvalId}`, idempotency key `approval:<approvalId>`;
- `authorize`: the caller is a member holding `ACTION_PERMISSIONS[actionType]`, and the action
  type is one that can be approved (not `cannotBeApproved`); otherwise `TenantDenied`;
- `resolveApproval`: reads the approval `FOR SHARE` (so it serializes with A-8) and returns
  the binding only when the record exists in the tenant, its status is `approved`, `now <
  expires_at` with `now` read from the injected clock after the lock is granted (a wait on
  the lock counts toward expiry), and `decided_by` is the caller. Otherwise `Conflict`: `approval_not_approved`
  (pending, rejected, revoked) or `approval_expired`; a missing record is `TenantDenied`.
Before dispatching, the edge reads the record as the caller: a record the caller may not see
(A-11) or that does not exist answers `NotFound`.
The dispatcher then compares the full binding as for every action, so a different actor,
target or payload is `BindingMismatch`. The unique approval index allows one committed
action per approval; a replay with the same key returns the stored result.
The edge `approve` call decides (A-6) and then runs (A-7) in a second transaction. If the
run fails, the approval stays `approved`; the decider repeats `approve`, with the same key or
a fresh one, and the run is retried under the same run key (A-6 retry). Once the action has
committed, the first key replays both steps.

**A-8. Revoke: `approval.revoke`.** Payload `{approvalId, note?}`. A `pending` or `approved`
approval becomes `revoked` with `revoked_by` and `revoked_at`. Owners may revoke any
approval; the requester may withdraw their own `pending` request. Revoking an approval whose
action already committed does not undo that action; it stops later delivery (A-10).
Anything else is `Conflict` with reason `approval_not_revocable`.

**A-9. Policy.** `APPROVAL_POLICIES` (`packages/core/src/approvals/policy.ts`) maps an action
type to `{request: Permission, required: boolean}`. Without an entry the request permission
is the action's own `ACTION_PERMISSIONS` entry and `required` is false. `required: true`
means a member session may not run the action directly: `memberAuthorize` refuses it with
`TenantDenied`, so it only runs through A-7. M3c adds `inbox.reply.send` here with
`{request: "inbox.drafts", required: true}`.

**A-10. Delivery re-check.** `checkApproval(tx, tenantId, approvalId, now)` returns
`{kind: "stored", standing, binding}` for a stored approval and `{kind: "direct"}` when no
record has that ID (direct approvals have none). `approvalForAction(tx, tenantId, actionId,
now)` does the same from an `actions` row, for outbox workers that hold `outbox.action_id`.
A worker delivers an event whose action ran under a stored approval only while its standing
is `approved` (not `revoked`, not `expired`).

**A-11. Reads.** `GET /v1/approvals` (newest first, keyset cursor, optional `status`) and
`GET /v1/approvals/:id`. `status=pending` means still open to a decision: stored `pending` and
`now < expires_at` (A-3). The filter runs in the query, before the page is cut, so expired
requests never use up a page or hide a live one behind the cursor. The clock is read inside
the read's transaction, so what expired while it waited for a connection is not listed. Any other `status` is the
stored one, and a list without `status` still holds expired requests, with that `standing`.
Members holding `approve` see every approval; other members see only the ones they requested
(another member's approval answers `NotFound`). Each record carries `standing` and
`executedActionId` (the action that ran under it, or null).

**A-12. Summary is the requester's text.** The approver UI must render the action type,
target and payload; `summary` is a hint written by the requester and is never the only thing
an approver sees.
A payload of IDs and digests does not say what will happen, so a queue card offers "Approve" only for a
type whose card shows everything that will (revision 11). This is an allow list, today only
`inbox.reply.send` with its `send` view (A-16): the bound address and the exact words. A card of any
other type, a new or unknown one too, shows the type, target and payload and can only be rejected; it
links to the screen that shows the content and approves it, or says that there is none yet. Those
screens are Customers' company details (`contact.profile.apply`), Site's images (`media.variant.approve`)
and Agents (`catalog.intake.apply`, `template.standing.grant`). A type joins the list when its card
shows what its own contract asks an approver to see. This rule is about the screen: the API's
`approve` (A-6) is the same for every type.

**A-13. Permission.** `approve` joins the permission list; owners hold it, staff do not.

**A-14. Reserved keys.** Idempotency keys are unique per tenant, and the run key
`approval:<approvalId>` shares that space with caller keys. `idempotencyKeySchema` therefore
refuses any caller key that starts with a prefix in `SERVER_IDEMPOTENCY_PREFIXES`
(`packages/contracts/src/http.ts`, compared case-insensitively), with `ValidationFailed`, on
every HTTP route and MCP tool. M3d adds its own server prefixes to the same list.

**A-15. Standing approval of a message template.** One approval may cover every send from
one template revision (`agents.md` G-19 owns the template tables):
- A revision is immutable and carries `content_digest`, a SHA-256 over its kind, channel,
  purpose, subject, body, variable names and timing. Any change to one of them writes a new
  revision; nothing edits a revision in place (column grants, as A-4).
- The grant is the action `template.standing.grant`, payload `{templateId, revision,
  contentDigest}`, target `{type: "message_template_revision", id: revisionId}`. It goes
  through A-5..A-7 like any proposal. `APPROVAL_POLICIES` holds `{request: "agents", required:
  true}` for it, so only an owner's approval runs it. The run checks that the payload's digest
  equals the revision's stored digest (`Conflict` `template_changed`) and that the revision is
  the template's current one (`Conflict` `template_superseded`), then records the approval as
  the revision's `standing_approval_id`. A later grant of the same revision may replace it
  only once the recorded approval has expired or been revoked.
- A send from a revision is a direct action of the kind's agent principal
  (`agent.reminder.queue` or `agent.review.queue`, `agents.md` G-14, G-19).
  Its payload names `templateRevisionId`, `standingApprovalId` and the variable values. Its
  handler reads the approval and the template row `FOR SHARE` and refuses with `Conflict`
  `template_not_approved` unless the approval's standing is `approved`, its binding names this
  revision and digest, and the revision is the template's current one.
- Writing a new revision makes it the template's current revision and, in the same
  transaction, revokes every `pending` or `approved` grant of the previous revision (A-8, note
  `superseded`). The writer holds `agents` (owners only), so A-8 allows it. From that commit
  no send uses the old revision, and the new one sends nothing until an owner approves it.
- A-10: for a send action, `approvalForAction` returns `{kind: "standing", standing, binding,
  current}` read from `standingApprovalId`, not `direct`. `approvalsFromRecords` answers
  `approved` only while the standing is `approved` and the revision is still current;
  otherwise `approval_revoked`. `approvalsFromRecords` passes the delivery's `contentDigest` to
  `approvalForAction` for the standing kind (today it does not,
  `packages/core/src/delivery/provider.ts:91-97`), and a delivery whose content is not the
  revision rendered with the variable values recorded on the send action (`agents.md` G-19)
  answers `approval_missing`. So a revoke, an expiry or a new
  revision stops every later delivery, including events already in the outbox.
- Consent, suppression, address and wallet checks run on every send as for any message
  (`delivery.md` D-5, D-6, D-9). A standing approval never waives them.
- A standing approval appears in A-11 reads like any other, with `standing` and the count of
  sends it covered.

**A-16. An approved send binds its destination and content (revision 6).** An owner approves a
message to one address, not to whatever address the contact has when the worker runs:
- Binding at request. A proposal of `inbox.reply.send` (an owner's or staff draft through
  A-5, or an agent draft, `agents.md` G-6) stores the payload `{replyId, destination}`, where
  `destination` is the contact's normalized email at request time (null when it has no usable
  one). The server resolves it; a requester cannot name an address. The stored payload is the
  A-7 binding, so the address is part of what the approver approved, and A-4 keeps it fixed.
- Content. A reply's subject and body never change once drafted: the runtime role may update
  only its status and decision columns (`20261020200000_inbox_home.sql`), so the approved words
  are the reply row's words. The send
  event carries those words and `destination` (`delivery.md` D-1).
- Run. The send handler compares the bound `destination` with the contact's current normalized
  email under the reply lock; a missing or different one is `Conflict` `destination_changed`
  with the current `destination`, and nothing is written.
- Templated sends (A-15). The queue action's payload carries `destination`, the contact's
  current address for the revision's channel (email or E.164 phone), and the send digest the
  standing check compares covers it, so an event naming another address answers
  `approval_missing`. When the address changed (or was cleared) after the run's read,
  the action refuses `Conflict` `destination_changed` and records nothing, so a later run
  queues the message for the new address.
- Delivery. The worker stores the bound address on the delivery and blocks
  `destination_changed` when the contact's current address for the channel differs or was
  cleared (`delivery.md` D-6). No new send is made and the reservation is released. A send
  whose earlier attempt has an unknown outcome is not repeated: the worker asks the provider
  (D-8), and only a "not found" answer ends it `destination_changed`.
- Re-approve. `approveReply` on a draft whose open proposal is bound to another address (or to
  none, made before revision 6) withdraws it (A-8, note `destination_changed`), proposes the
  send again for the current address, and answers 409 `destination_changed` with the new
  `approvalId`, so the owner approves the new address only after seeing it. On a reply whose
  delivery ended `destination_changed` it drafts the same subject and body again as a new
  reply, proposes that, and answers 409 `destination_changed` with the copy's `replyId`; one
  failed reply gets one copy, whatever key or owner asks. With no open proposal, one whose last proposal
  was bound to another address is proposed again with the same 409 before any approval. A
  retry of either call with the same key gives the same answer and creates nothing more; the
  key cannot be reused on another reply (`IdempotencyConflict`). The call may name the address
  the owner saw (`{ destination }`); when it is not the current one, the answer is 409
  `destination_changed` and nothing is recorded. A proposal made during the call that binds
  another address than the one the call checked (the address changed in between) is left
  pending with the same 409, not approved. That answer may be lost, so while the reply is a draft a retry with the same key
  gives it again until the call names the bound address; the same goes for a call that stopped, or still runs, between the
  proposal and the approval (revision 14, not for an order reply, which has one address). When the retry names the current
  address and the proposal binds another one or none, the send is proposed again as above, so no key is held to an address
  that changed once more. A reply that is no longer a draft answers `not_draft`. A call that withdrew a stale proposal and failed
  before proposing again finishes both steps on a retry with the same key.
  An approval another owner decided stays theirs (409 `approved_by_other`) before any of this.
- Re-approve by approval ID (revision 10). `POST /v1/approvals/:id/approve` (A-6) approves
  exactly the approval it names. When its run is refused `destination_changed`, one action,
  `inbox.reply.rebind` `{ replyId, approvalId, nextApprovalId }` (permission `approve`, never
  proposed itself), withdraws that approval (note `destination_changed`) and proposes the send
  again for the current address in the same transaction. The new proposal keeps who asked
  (`requested_by`), the summary and how long it stays open, counted from the moment its locks are held. The answer is 409
  `destination_changed` with the `destination` and the new `approvalId`: nothing is sent, and
  the owner approves the new address after seeing it. The call never approves the new proposal
  itself. A failure before the action commits leaves the approval as it was, and its decider
  finishes with any key. After it, the same key gives the same answer and creates nothing more,
  the same key for another approval is refused (`IdempotencyConflict`), and any other key finds
  the named approval `approval_not_pending`. A reply that is no longer a draft (sent or discarded
  meanwhile) is refused `not_draft` and nothing is withdrawn or proposed.
  An approval that already names the current address is refused `destination_unchanged` and nothing changes (revision 14):
  when the address came back during the call, the call runs the approved send once more instead. When that run meets one
  more change, the answer is 409 `destination_changed` without an `approvalId` and the approval stays approved and unsent:
  its decider approves it again by its ID, which moves it.
  An approval withdrawn for any other reason keeps A-7's `approval_not_approved`.
  When the customer has no address left, the new proposal is bound to none
  (`destination: null`). Approving that one is refused `no_email` and leaves it approved and
  unsent (A-6): its decider approves again once there is an address, which proposes the send
  for it as above.
- Order replies (revision 9, `connections.md` C-33). A reply that tells a customer about a matched order may go only
  to the address the order was placed from. It is never proposed or drafted again for another address: while the
  contact's address is not the matched one, the proposal, the approval (`approveReply` or by its ID) and the send answer
  409 `order_reply_address` and write nothing: no proposal is withdrawn and none is made. (An address that is saved at the
  same moment as an approval or a send: `connections.md` C-33.) An approval that was decided
  before the address changed stays `approved` and runs only once the address is the matched one again. Once such a reply is
  no longer a draft, `approval.request` for any action on it answers 409 `not_draft` (revision 12), so that nobody's words about the
  order are stored after its erasure (C-34).
- Read. A-11 records of `inbox.reply.send` carry `send: {contactId, channel, destination,
  subject, body}`: the bound address from the stored payload and the reply's words, so the
  queue shows what the owner approves. Other action types carry `send: null`.
- Unbound sends. Booking notices and voice texts (`booking.md`, `twilio.md`) carry
  `destination: null` and keep the earlier rule: they go to the contact's current address.
  Deliveries ingested before revision 6 have no bound address and keep that rule too.

**A-17. The approvals queue (revision 7).** One list shows an owner every pending approval of
every action type, whatever client renders it, so what a card needs comes from the API:
- `GET /v1/approvals/summary` answers `{pending: n}`: the number of rows the caller's own
  `status=pending` list holds at that instant, under the same visibility (A-11) and expiry.
- `requester` says who asked: `{kind: "person", memberId, role, email}` for a member (all three
  null once they left the team), `{kind: "agent", agent}` for an agent kind, `{kind:
  "seat", seat}` for a seat, or `{kind: "system", name}` for a service principal, with the names
  the action log uses.
- `contact` is `{id, displayName}` of the customer the approval concerns: the recipient of an
  `inbox.reply.send`, or the target of an action on a contact. Null for any other action and
  when the contact is gone. The name is the current one; the address a send goes to is the
  bound `send.destination` (A-16), never the contact's current address.
- Only the A-11 reads carry these two fields. The result of an action (request, approve, reject,
  revoke) is stored for good, so it does not gain the contact's current name or the requester's
  email. It holds the proposed payload and the `send` view as before.
- A card of a send shows the contact's name, `send.destination`, the channel, the full subject
  and body, the requester and the expiry. Any other card shows the action type, the target and
  the payload (A-12).

**A-18. Alert devices (revision 15).** An owner can ask for an alert on a phone when an approval waits:
- A device is one browser's push subscription (`alert_devices`): the endpoint address its push service gave it, the two
  keys that encrypt messages to it (`p256dh`, `auth`), the member who turned alerts on and `enabled_at`. Its ID derives from
  the tenant and the endpoint, so one subscription has one row in a company, and it belongs to the member who turned alerts on last.
- `POST /v1/alerts/devices` `{endpoint, keys: {p256dh, auth}}` turns alerts on (action `alert.device.add`) and
  `DELETE /v1/alerts/devices/:id` turns them off (`alert.device.remove`). Both need `approve`, and neither can be
  proposed as an approval. Turning on again changes nothing but the keys; for another member it starts over. Turning off
  a device that is gone or is not the caller's answers `removed: false`.
- The endpoint must be an `https` address of a known push service (Google, Apple, Mozilla, Microsoft), because our server
  calls it. Any other address is `ValidationFailed`.
- The endpoint and its keys never enter the action, its result or the outbox: the action holds the device ID and a digest of
  the subscription, and the result the device as `GET` shows it. No read returns them.
- `GET /v1/alerts` (`approve`) answers `{publicKey, devices: [{id, fingerprint, enabledAt}]}`: the caller's own devices,
  where `fingerprint` is the SHA-256 of the endpoint, so a phone finds itself in the list. `publicKey` is the server's
  key that a browser subscribes with (`WEB_PUSH_PUBLIC_KEY`). It is null when the server has none: alerts cannot be
  turned on then, and `POST` answers `NotFound`.
- A member has at most 10 devices; the oldest goes when an 11th is added. A member who is removed, or whose
  new role lacks `approve`, loses theirs.

**A-19. One alert per approval (revision 15).** A worker looks for waiting approvals and sends the alerts:
- A device gets an alert for an approval that is `pending` and unexpired, was requested at or after its `enabled_at`, and
  was requested by someone else: nobody is alerted to their own request. The device's member must hold
  `approve` at that moment, so an owner who became staff gets none.
- `approval_alerts` holds one row per approval and device. It is committed before the push service is called, and a row
  whose outcome is not known (a timeout, a crash) is never sent again: at most one alert, and Home's count still shows
  what waits. Only when the push service answered that it did not take the message is it tried again, up to 3 times in all.
- What arrived together goes in one message, and a device gets at most one message in 5 minutes. What arrives within
  those 5 minutes waits for the next message. Turning alerts off and on again makes a new device, so its 5 minutes start over.
- The message holds a count and, when it is about one approval, that approval's ID. It holds nothing else: no
  customer, address, message text, summary or company name. The phone shows fixed words, so none of these can reach a
  lock screen. It is also encrypted to the device, so the push service cannot read it.
- A push service that answers 404 or 410 has dropped the subscription, and the device is deleted.

**A-20. Turning alerts on and opening one (revision 15).** Every owner client follows these:
- It asks for permission only after the owner taps "Turn on alerts". A refusal changes nothing else: every screen works as
  before, and Home says that alerts are off.
- Tapping an alert about one approval opens that approval's card, and one about several opens the queue. A signed-out
  owner signs in first and then lands there. An approval that no longer waits, or that the signed-in member cannot see,
  says so.
- Signing out turns alerts off on that phone. When a session only ended they stay on, because an alert leads back through
  sign-in. A phone that still takes another member's alerts says so, and whoever is signed in can turn them off there.

## Source record

**F-1. Table.** `source_records` (migration `20261020100100_source_records.sql`): `tenant_id`,
`id`, `subject_type`, `subject_id`, `source`, `source_ref`, `observed_at`, `fresh_until`,
`revision`, `recorded_by`, `recorded_at`, `updated_at`. One row per tenant, subject and source
(`UNIQUE (tenant_id, subject_type, subject_id, source)`). Tenant FK, forced RLS, two-tenant
denial under the runtime role.

**F-2. Subjects.** `subject_type` is one of `contact`, `deal`, `booking`,
`booking_resource`, `intake_item`. The subject must exist in the caller's tenant
(`TenantDenied` otherwise). Recording needs the subject's permission: `customers` for
contacts and deals, `calendar` for bookings and resources, `intake` for intake items.

**F-3. Source names.** `source` matches `^[a-z][a-z0-9_.-]{0,62}$` (for example `owner`,
`website`, `import`, `google_calendar`). `source_ref` is an optional opaque reference (1 to
500 characters), for example a provider's record ID or a booking page ID.

**F-4. Observe: `source.observe`.** Payload `{sourceRecordId, subject: {type, id}, source,
sourceRef?, observedAt?, freshForMinutes?}`; target `{type: "source_record", id:
sourceRecordId}`. The edge derives `sourceRecordId` from tenant, subject and source, so the
same subject and source always name the same record. `observedAt` defaults to the
dispatcher's clock and may not be later than it (`ValidationFailed`). It must lie in UTC
years 0001 through 9999 (`supportedInstantSchema`); a time outside is refused with
`ValidationFailed` and nothing is written. `freshForMinutes` is 1 to 525600 (one year);
absent means the fact does not go stale (`fresh_until` NULL).
`fresh_until = observedAt + freshForMinutes`; it and the dispatcher's clock must lie in the
same range, or the request fails with `ValidationFailed` and nothing is written. Records and
replayed results accept any stored UTC ISO instant.

**F-5. Monotonic.** The first observation inserts the row with `revision = 1`. A later one
with `observedAt` after the stored `observed_at` replaces `source_ref`, `observed_at` and
`fresh_until`, increments `revision` and sets `updated_at` to the dispatcher's clock, or to
`recorded_at` when that is later (the clock is read before the record lock, so a writer that
read it earlier can take the lock after a later insert). An observation that is not newer
(late or replayed out of order) changes nothing and returns the stored record with
`applied: false`. The row is locked `FOR UPDATE` before the comparison.

**F-6. Freshness.** A record is fresh when `fresh_until` is NULL or `now < fresh_until`,
against the injected clock. `requireFresh(tx, tenantId, subject, now, {source?})` returns the
freshest matching record or throws `Conflict` with reason `stale_source` (no record, or none
fresh).

**F-7. Reads.** `GET /v1/sources?subjectType=&subjectId=` lists a subject's records, most
recently observed first, each with `fresh`. Same permission as F-2.

**F-8. Immutability.** The runtime role may INSERT a record and UPDATE only `source_ref`,
`observed_at`, `fresh_until`, `revision` and `updated_at`; it may not DELETE.

## Tests

- Catalog isolation (`packages/db/test/isolation.test.ts`) covers both tables.
- `packages/core/test/approvals.test.ts`: request, approve and run, reject, revoke before and
  after a run, expiry against the injected clock, staff denied deciding, staff sees only own
  requests, two-tenant denial, required actions refused directly, one action per approval,
  concurrent approve-run and revoke, binding immutability under the runtime role, partial
  revocation and decision columns refused, the clock read after the row lock, a failed run
  retried with a fresh key, reserved run keys refused.
- A-11, A-17: `packages/core/test/approvals-queue.test.ts` under the runtime role: a first page
  that would be full of expired requests, the next cursor, the instant of expiry between two
  pages and during a wait for a connection, the count, staff and tenant B, the recipient's name
  beside a bound address that has since changed, each kind of requester, another tenant's
  contact never named, and neither field in a stored result.
- A-18: `packages/core/test/alert-devices.test.ts` under the runtime role (on, off, on again, another member on the same
  phone, the limit, staff, tenant B, a removed member, refused addresses and keys, nothing secret in the stored action) and
  `apps/api/test/alerts.test.ts` over HTTP, also with no key set.
- A-19: `packages/core/test/alert-worker.test.ts` with a fake push service that checks the signature and decrypts as a browser
  does (the RFC 8291 example, one alert only, grouping, three workers at once, refusals, unknown outcomes, a dropped phone, who
  gets none, nothing private in the message) and `apps/api/test/approval-alerts.test.ts` for the cron.
- A-20: `apps/dashboard/test/alerts.test.ts` and `test/service-worker.test.ts` (this browser's state, the screens, the words of
  an alert, the tap), `apps/dashboard/e2e/alerts.spec.ts` with the browser's own parts faked (on, off, a refusal, the opened
  card) and `apps/dashboard/e2e/live/approvals.spec.ts` (the link after sign-in, against the real API).
- `packages/core/test/sources.test.ts`: observe, monotonic replays, freshness edges, subject
  ownership, permission per subject, `requireFresh`, lock order that differs from clock order.
- API and MCP tests cover the routes and tools.
- A-15: `packages/core/test/template-approvals.test.ts` under the runtime role: a
  send before the grant runs is refused `template_not_approved`; an owner's grant covers many
  sends; staff cannot approve the grant; a grant whose digest no longer matches is
  `template_changed`; a new revision revokes the old approval, a send from the old revision is
  refused, and an event already queued from it blocks `approval_revoked` at delivery; a revoked
  or expired grant blocks queued deliveries; a delivery whose content differs from the
  rendered revision blocks `approval_missing`; consent and suppression still block a covered
  send; two-tenant denial on the template tables.

- A-16, by approval ID: `packages/core/test/approvals-changed-address.test.ts` (nothing sent, the
  stale request withdrawn and one new one queued; the same key replays and is refused for any
  other request; a failure halfway changes nothing; a reply discarded or sent meanwhile gets no
  request; two calls at once make one new request, and the losing key hears
  `approval_not_pending`; an approved request whose run never
  happened; who asked and the time limit are kept; no address left, then a new one; an
  unchanged send, a sent one and a staff caller stay as before).
- A-16: `packages/core/test/m3-reply-delivery.test.ts` (owner draft: the approval read shows
  the bound address and words; a changed email after approval blocks `destination_changed`
  with no provider call, the reply shows why, and re-approving drafts a copy for the new
  address that then sends; a stale proposal is proposed again, also with no open one; a retry
  replays the same `approvalId`; a named stale address is refused; a cleared email blocks
  `destination_changed`; an owner's own draft is bound; a requester cannot name the address; a
  changed phone does not stop an email), `delivery/worker.test.ts` (a bound send with an unknown
  outcome is looked up, not repeated), `agents.test.ts` (agent draft, email and phone changed), `template-approvals.test.ts`
  (email and SMS reminders, an event naming another address answers `approval_missing`, and a
  message queued before revision 6 still sends unbound),
  `inbox.test.ts` (the 409 and its replay) and `delivery/policy.test.ts` (the digest covers the
  destination).

## First slice (A-15)

Lands with `agents.md` G-19's first kind, `appointment_reminder`. Acceptance test: an owner
approves revision 1 of a reminder template; two bookings get reminders through the outbox; the
owner changes one word, which writes revision 2; a third booking gets no reminder until the
owner approves revision 2; a reminder from revision 1 still in the outbox is not delivered.

## Known limits (A-15)

- A standing approval expires like any approval, at most 30 days after it was requested (A-5).
  An owner then approves the same revision again. Whether standing approvals may live longer is
  an open question.
- A-15 covers message templates only. Standing approvals of other actions need their own rule.

## Known limits (A-16)

- Rows queued before revision 6 have no bound address (`bound_address` null) and keep the old
  rule: they go to the contact's current address. Only sends approved after the deploy are bound.
- The API and the delivery worker deploy together (both are `apps/api`). An older worker
  rejects an event with `destination` and an older one ignores `bound_address`, so revision 6
  must not run beside an older worker. The dashboard's strict schemas see the new `send` and
  `deliveryReason` fields, so the dashboard deploys with the API.
- Before deploying, check that no approval-coupled send is still queued (no unprocessed
  `message.send_requested` event and no unfinished delivery for a reply or template): those
  carry no binding and keep the old rule.
- A standing template approval (A-15) approves a template revision, not an address. A templated
  send binds the address when its action is queued, and a change before delivery voids it.
- Booking and voice notices are not owner-approved sends and stay unbound (`destination` null).
- A templated send blocked `destination_changed` leaves its run decision `queued`, so a later run
  does not queue a replacement for the same booking. Recovery is ZSB-65.

## Known limits (A-17)

- An approved action whose run failed (A-6) is `approved`, not `pending`, so the queue and the
  count no longer hold it. Its decider retries it with `approve` (A-6).
- No screen yet shows and approves an outreach campaign (`outreach.campaign.activate`), nor an action
  that a member asks for over the API or an outside tool proposes (a contact, a deal, a booking). The
  queue can only reject those (A-12); approving one takes the API.
- Site and Agents approve a request of their own. An older request for the same image, price list or
  wording stays in the queue until it is rejected or expires.
- When a draft reply is discarded by a member who may not withdraw its approval (A-8), that
  approval stays pending until it is decided or expires. Approving it answers `not_draft` and
  sends nothing.
