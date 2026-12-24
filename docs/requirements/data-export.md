# Owner data export

Status: revision 3 (2026-12-24: EX-11 adds the size limit, and where the focus goes when the owner role is
lost). Revision 2 (2026-12-24: EX-3 says what free text can hold, EX-8 counts from after the wait, EX-11
is written out). Revision 1 (2026-12-24, ZSB-30, backlog B13). Built. The API is in `packages/core/src/export/`,
`packages/contracts/src/export.ts` and `/v1/exports`; the screen and the saved file are in
`apps/dashboard` (`src/components/account/export-view.tsx`, `src/lib/export-file.ts`). Code follows
this file; a change to a numbered rule needs a new revision of this file first.

Scope: an owner takes a copy of the business's own records out of BrainDead: contacts, deals,
bookings, inbox replies, company facts, approvals and the action log. It serves
`docs/direction.md` F6 and trust rule 10.

Out of scope: deleting a customer or the business (B14), importing an export again, scheduled
exports, sending an export by email or to a third party, and an export for staff, a token or an
agent.

## Evidence and decisions

- **No stored file.** The export is read from the live tables page by page and the browser builds
  the file. Nothing is written to a bucket or a table, so there is no copy of the customer list to
  protect, expire or delete, and no new table.
- **A start, then reads.** The start is an action, so it has a receipt and a limit. The rows come
  from plain reads bound to that action. Contents never pass through an action result, because the
  dispatcher copies every result into the outbox.
- **A list, not "everything".** Every exported field is named in `EXPORT_COLUMNS`. A new database
  column is not exported until someone adds it there.
- **409, not 429, at the limit.** The repo answers counted daily caps with `Conflict` and a reason
  (`inbound-email.md` IE-17, `plans.md` PL-25). 429 tells the person to wait a minute, which is
  wrong for a daily limit.
- **An own permission.** `export` is separate from `reports` or `business`, so a later role can hold
  one without the other. Only owners hold it.

## Rules

**EX-1. Files.** An export has seven files: `contacts`, `deals`, `bookings`, `replies`,
`company-facts`, `approvals` and `actions`. Each is a flat list of rows. A cell is text, a number or
null; an instant is ISO 8601 in UTC with milliseconds; money is in minor units beside its currency.

**EX-2. Columns.** The columns are exactly these, in this order (`EXPORT_COLUMNS`).

| File | Rows | Columns |
|---|---|---|
| `contacts` | every contact | `id`, `name`, `email`, `phone`, `emailConsent`, `emailConsentSource`, `emailConsentAt`, `smsConsent`, `smsConsentSource`, `smsConsentAt`, `emailStopped`, `smsStopped`, `createdAt`, `updatedAt` |
| `deals` | every deal | `id`, `contactId`, `contactName`, `title`, `pipeline`, `stage`, `stageOutcome`, `valueMinor`, `currency`, `leadSource`, `wonAt`, `createdAt`, `updatedAt` |
| `bookings` | every booking, cancelled ones too | `id`, `resource`, `timeZone`, `startsAt`, `endsAt`, `status`, `source`, `outcome`, `customerContactId`, `customerName`, `customerEmail`, `customerPhone`, `customerNotes`, `cancelledAt`, `cancelReason`, `createdAt` |
| `replies` | every reply, drafts and discarded ones too | `id`, `contactId`, `contactName`, `channel`, `subject`, `body`, `status`, `draftedBy`, `approvedBy`, `createdAt`, `approvedAt`, `discardedAt`, `settledAt`, `failureReason` |
| `company-facts` | one row per fact that is set, per address part, per service, per weekday and per policy | `fact`, `label`, `value`, `setBy`, `setAt` |
| `approvals` | every approval | `id`, `actionType`, `targetType`, `targetId`, `summary`, `status`, `requestedBy`, `requestedAt`, `expiresAt`, `decidedBy`, `decidedAt`, `decisionNote`, `revokedBy`, `revokedAt`, `revokeNote`, `sendTo`, `executedActionId` |
| `actions` | every action | `id`, `createdAt`, `actionType`, `actor`, `targetType`, `targetId`, `approvalId`, `approvalStatus`, `outcome` |

- A person is shown by their membership email, an agent as `agent:<kind>`, a seat (`agents.md` G-23) as
  `seat:<name>` and a service as `system:<name>`. Someone who is no longer a member is shown by their ID.
- `email` is null for a contact stored with a placeholder address. `emailStopped` and `smsStopped`
  hold the reason messages to that address are stopped, or null. A phone-call consent names its
  source as `twilio-voice` without the call's ID.
- `status` of an approval is its standing at the time of the read, so a lapsed one says `expired`.
  `sendTo` is the address an `inbox.reply.send` approval bound (`approvals.md` A-16).
- The `actions` file is the redacted log of `GET /v1/actions`: the same reader, no payload and no
  result.

**EX-3. Never exported.** No column of any file holds:
- an action's `payload` or `result`, or an approval's `payload` (both can hold a secret reference, a
  sealed token or a message);
- a token, key, signed link, lease, idempotency key or provider ID: `message_deliveries` gives only
  the final reason of a failed reply, never its body or request, because those carry booking and
  unsubscribe links;
- anything from `inbound_emails` (`inbound-email.md` IE-30), calendar and mailbox connections,
  automation tokens or the plan and wallet records.

This is a rule about columns. Text that a person wrote (a name, note, title, subject, reply, summary,
reason or company fact) is exported as written, because it is the business's own record. So a booking
link or a password that someone pasted into such a text is in the file, and `about.txt` says so.

Records that exist and are not in an export yet, so the screen must not call it "everything":
website requests without a booking, received email, researched company details of a contact, sites
and media, outreach campaigns, texts and automatic messages, voicemails and transcripts, the team
list, the tasks of the agents, connected accounts, and the plan and wallet records.

**EX-4. Start.** `POST /v1/exports` with an `Idempotency-Key` runs the action `tenant.export` on the
tenant itself with an empty payload, and answers 201 `{ actionId, result: { startedAt, expiresAt,
rows } }`. The action's ID is the export's ID. `rows` holds one count per file as the database stood
at the start. The same key replays the same export. The result, the outbox event and the log hold
these instants and counts and nothing else.

**EX-5. Who.** The caller needs the `export` permission, which only owners hold. It is read from the
live membership under the membership lock in every transaction: on the start, on a replay of the
start and on every page. An owner made staff, or removed, gets 403 on the next request, with the
same key or a running export's ID. No other way in exists: `tenant.export` is in
`NEVER_APPROVED_ACTIONS`, so nobody can ask for approval of one; running an approval refuses every
action type on that list, even for an approved row written some other way; the handler checks the
permission itself, so an agent, a worker or a token cannot run it; and the MCP and automation
surfaces have no export tool.

**EX-6. Pages.** `GET /v1/exports/:id/files/:file[?after=<id>]` answers `{ file, items, nextAfter }`.
Rows come in ID order; `after` is the last ID of the page before, and `nextAfter` is null on the last
page. `company-facts` is always one page. The export must be one the caller started: another
tenant's, another owner's or an unknown ID is 404. An hour after the start every page answers 409
`export_expired`. Answers carry `Cache-Control: no-store`.

**EX-7. Which rows.** A page holds rows created at or before the start (`requested_at` for approvals),
so a record made during the download does not move the pages. It is not a snapshot: a row changed
after the start is exported as it is when its page is read, and a record that was still being saved
at the start can be missing, or be in one file and not in another. So `rows` is an estimate for a
progress display and a difference from the rows delivered is not an error. Company facts are the
current ones. The `actions` file includes the export's own row.

**EX-8. Limit.** A business can start 5 exports in any 24 hours, all owners together. The next start
is 409 `export_limit` and writes nothing. Starts of one tenant are counted under a transaction lock
taken last, after the membership and idempotency locks (a start takes no plan lock), so two starts
cannot both take the fifth place. The 24 hours, the start and the expiry use the time read after that
wait. A replay does not count again.

**EX-9. Read-only plan.** `tenant.export` is on the read-only list of `plans.md` PL-8, and the pages
are reads, so a business whose plan has lapsed can still take its data out. No plan limit counts it.

**EX-10. Trace.** The start is an ordinary action: it appears in the action log with the owner who ran
it and a receipt. Contents are never written to an action, the outbox, an error or a log line.

**EX-11. Screen and file.** Owners see "Export your data" in the account menu, at `/account/export`;
staff do not, and the page tells them it is for owners.
- The page says what is and is not in the export (EX-3), starts it, shows progress against `rows` and
  offers one ZIP file. A difference from `rows` is not an error (EX-7).
- The ZIP is named `business-export-<date>.zip` and holds one UTF-8 CSV file per list, with the columns of
  EX-2 in that order, and an `about.txt` with the row counts, how to read the files and what is missing.
- Customers write their own names and notes, and a spreadsheet runs a cell that starts with `=`, `+`, `-`
  or `@` as a formula. Many countries use `;` as the list separator, and there a quoted text no longer
  holds together. So in every text an apostrophe goes in front of such a sign (its full-width form too,
  and after quotes or spaces) at the start of the text and after every `;`, tab and line break. Numbers
  and E.164 phone numbers stay as they are.
- The browser builds the file. The rows and the file live only in the open page: leaving it or signing
  out there drops them, and so does the next request after the owner role is lost: the message that the page
  is for owners then gets the focus. No cache keeps them.
- A plain ZIP cannot hold more than 4 GB. The page makes no file then, and says so.
- When the connection drops, the next try goes on from the same page of the same export, so it does not
  use another of the five starts. A 408 of the dashboard's own proxy counts as a dropped connection. After `export_expired` the next try starts a new export. Offline, a
  start fails at once and is not kept for later.
