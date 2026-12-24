# Data retention and deletion

Status: revision 1 (2026-12-24, ZSB-31, backlog B14). Contract only; nothing here is built yet, except where
a row of the inventory says "built". Code follows this file; a change to a numbered rule needs a new
revision of this file first.

Scope: what personal data the hub stores and for how long; how an owner deletes one customer, or the whole
business; who applies it; and what stays afterwards. It serves `docs/direction.md` F6 and trust rule 10, and
`docs/vision.md` D-7.

Out of scope: a deletion that the customer starts themselves (the owner starts it for them), deleting by
staff, a token or an agent, importing data again, refunds, closing accounts at other companies, and
hand-written operator deletes. Shopify's own deletion requests keep their rules (`connections.md` C-24,
C-34).

## Evidence and decisions

- **A receipt cannot change, and holds no text.** The ticket says receipts are "redacted in place". The run
  plan says the rule that receipts cannot change is never loosened. Both hold when the receipt is named
  exactly. A row of `actions` has two parts. The *receipt* is who, what, on which record, under which
  approval, when, and the outcome word. It holds IDs, fixed words and a time, and it is all the action log
  ever shows. The *working copy* beside it (`payload`, `result`, `idempotency_key`) exists so that a
  repeated request gets the same answer. It can hold a customer's words, and the log never shows it. Erasing
  empties the working copy and leaves the receipt alone (DR-2, DR-3).
- **Stricter than today.** Now the service role may update or delete any `actions` row. DR-2 takes that away
  in the database, for every role.
- **Rejected: a second table for the working copy.** It gives the same result, but moves the whole
  production history and every reader of it.
- **The customer's row stays, without the customer.** Bookings, deals, replies, deliveries and requests
  point at the contact with foreign keys, and the business needs its past calendar and its deal totals. So
  the contact becomes "Deleted customer" and the linked rows lose their text. Only rows that are nothing but
  personal data are deleted.
- **Unknown text goes.** The working copies hold many shapes, and new ones appear. The eraser keeps what it
  knows to be harmless (IDs, numbers, times, fixed words) and erases every other string. A shape nobody
  thought of then loses too much, never too little.
- **A wait before the end.** A deletion cannot be undone, and the backups are not a way back for one
  customer. A day for a customer and a week for the business let an owner take back a mistake.
- **A worker, not the request.** The API's login can delete almost nothing, on purpose. The request only
  records the owner's decision. A worker with the service login applies it.

## Rules

### Receipts

**DR-1. The two parts of an `actions` row.**

| Part | Columns | Can hold text |
|---|---|---|
| Receipt | `tenant_id`, `id`, `actor_id`, `action_type`, `target`, `approval_reference`, `created_at`, and in `result` the words `outcome`, `status`, `notice`, `customerNotice`, `changed`, `applied` and the IDs `id`, `approvalId` and `contact.id` | No: IDs, action names, fixed words, booleans and one time |
| Working copy | `payload`, everything else in `result`, `idempotency_key` | Yes |

The action log, the receipt screen and the export read the receipt only
(`packages/core/src/actions/log.ts`).

**DR-2. A receipt never changes.** The database refuses, for every role, the service role and the table's
owner included: an update of a receipt column or of one of the words and IDs in `result`, a delete, and a
truncate. The service role loses its DELETE on `actions`. A deletion of a customer or of the business does
not remove a receipt either.

**DR-3. Erasing a working copy.** The service role alone does it. Every string in `payload` and `result`
becomes `[erased]`, except a UUID, an instant, and a fixed word under a key on a short list (`status`,
`channel`, `actionType`, `currency` and the like). Keys, numbers, booleans and nesting stay, and so does
what DR-1 calls the receipt. `text_erased_at` marks the row. The dispatcher answers a late repeat of such a
request with the usual 409 and never with the emptied result. An `idempotency_key` with an email address or
phone number in it becomes `redacted:<action id>`, a prefix that no caller can use. That repeat is a new
request, because nothing is left to compare it with.

The same eraser empties `outbox.payload`, `webhook_deliveries.body` and the payload of an approval. This is
the form of this worker only. The two Shopify erasures (C-24, C-34) keep theirs, and the database guard
checks DR-2 and nothing more.

**DR-4. Rows that keep their words by a guard.** No role may change the text of an `inbox_replies` or
`approvals` row, and that stays so. The eraser replaces such a row in one statement: it goes, and comes back
with the same ID, people, steps and times, and with `[erased]` for its text. C-34 does the same in two
statements today, which the database refuses as soon as an agent's draft points at the row. Slice 3 gives
both the one-statement form, and revises `inbox-home.md` I-4 for it.

### Deleting one customer

**DR-5. The request.** An owner opens a contact, chooses "Delete customer", sees the name and what will
happen (DR-9, DR-10), and confirms on that card. `POST /v1/contacts/:id/erasure` with an `Idempotency-Key`
runs the action `customer.erasure.request` on that contact. It writes one `erasure_requests` row, due 24
hours later. Until then nothing changes, the contact shows when it will be deleted, and any owner can take
it back (`erasure.cancel`). A second request while one is open returns the open one.

**DR-6. Who.** Only owners hold the new permission `erase`. It is read from the live membership in the
action's own transaction, on a replay too. `customer.erasure.request` and `business.erasure.request` are in
`NEVER_APPROVED_ACTIONS`: nobody can propose one for approval, and no approval can run one. The MCP and
automation surfaces have no erasure tool. Asking, and taking back, work on a read-only plan (`plans.md`
PL-8), and so do the two receipts of the worker (DR-12, DR-15), because a business that closes has often
ended its plan. Another tenant's contact or request is 404.

**DR-7. What counts as this customer.** The worker starts from the contact's ID, email and phone, and
collects:
1. every row that points at the contact, and every row that points at one of those rows;
2. the older addresses in those rows, from the columns that hold the customer's own address and from no
   text: what a request was sent with, where a message went, who called, who wrote. An address that another
   contact has, or that the business or a member uses, is left out, unless it is this contact's own;
3. every row with one of these addresses that points at no contact: received email, calls, voicemails,
   outreach prospects, and requests waiting for review;
4. every working copy, event and approval that names an ID or address found so far.

A row that points at another contact is left alone, even with the same phone number: two people can share
one. So is received email that somebody linked to another contact, and a waiting request that has the phone
number of the customer but another email address: it stays in the Inbox, where the owner can decide. A name
alone is never used to find a row. Actions about the business itself (site, media, setup, team, plan,
wallet, connections, tokens, alerts) are left alone, so an owner who tests with their own address does not
lose their own records.

**DR-8. The rows.** What happens to each kind is in the inventory. In short:
- the contact keeps its ID, is called "Deleted customer", and has no phone or consent. Where a table needs
  an address, it gets `<row id>@erased.invalid`, which no message can go to. `erased_at` is set, and nobody
  can change the row again;
- text about the customer becomes `[erased]`, or "Deleted customer" where a name or title is needed;
- an open draft is discarded and an open approval is revoked. A message not yet sent finds no approval or no
  address, so the delivery worker ends it unsent and releases the money held for it (`delivery.md`, as after
  C-34);
- a request that waited for review is closed as linked to the deleted customer;
- contacts, the Inbox and search leave the contact out, and its requests no longer count as waiting.
  Bookings and deals keep their place and say "Deleted customer".

**DR-9. Upcoming bookings stay.** The time stays taken until someone cancels it. The confirm card says how
many there are, because after the deletion nobody can tell the customer.

**DR-10. What stays on purpose.** The confirm card names both:
- a **do-not-contact address** (`suppressions`). Without it, the next import could write to a person who
  said stop. It holds the address or number, the channel, the reason and the time, and no name. A "no" that
  is stored with the contact goes on this list first, and so does an address that ever got a marketing
  message or an outreach email. The unsubscribe link in an old message then has nothing left to do, and
  answers that the business no longer has the address;
- **proof of consent to a text-back** (`voice_textback_consents`): the number, the words the caller heard
  and the time. It is the answer to a later complaint about a text.

**DR-11. Two passes.** The worker claims a due request with a lease and erases in one transaction, in the
lock order of C-34: approval, event, delivery, reply. A model draft, a call or a delivery that was being
saved at that moment can commit just after it. So the pass runs again, at least 15 minutes after the first,
for every row but the contact's own. Only then is the request finished. For the second pass the request row
keeps the collected addresses, and the transaction that finishes it clears them. Both passes can be repeated
after a crash. Someone who writes to the business after the first pass is a new customer.

**DR-12. The receipt of a deletion.** With the last pass the worker runs `customer.erasure.finish` as the
system actor `erasure`, through the one action path, on the same contact. The result holds the outcome
`completed` and one count per kind of record, and nothing else. The log then reads: an owner asked, the
system finished.

### Deleting the business

**DR-13. The request.** Owners find "Delete this business" in the account menu, at `/account/delete`. The
page offers the export first (`data-export.md`), says what stays (DR-16) and asks for the business's name in
a text box. `POST /v1/erasures/business` runs `business.erasure.request` on the tenant, due 7 days later.
Every member sees a notice with the date from then on, and any owner can cancel it there. Until the due time
the business works as before.

**DR-14. Close these first.** The request is refused with 409 `close_first` and a list while the business
has a paid plan that will renew, or a connected store, calendar or mailbox. Each has its own screen that
ends it at the other company too, and the hub does not guess there. It is checked again at the due time: a
request that fails then ends as `stopped`, with the list, and deletes nothing. A wallet balance does not
block. The page shows it, and says that it is lost and that a refund has to be asked for first.

**DR-15. The order.** The worker takes these steps, each in its own transactions and each safe to repeat:
1. the disconnected connections go, then members, tokens, alert devices and the public host names, so that
   nobody gets in and the site is offline. The user IDs of the members are kept on the request until step 4;
2. the files go: every object under the tenant's own prefix;
3. customers are erased as in DR-8, and then the rows are deleted, children first;
4. the sign-in users of the former members go, so that a person can sign up again. A user is found by ID,
   never by email, and goes only when its tenant claim names this tenant;
5. the tenant is renamed "Deleted business", without its owner's email address;
6. the receipt `business.erasure.finish` is written, with counts, and the request is finished.

Rows are deleted by one database function that only the service role may call. The database itself checks
that this tenant's own deletion is running. Outside of one, append-only tables stay append-only for every
role, and for every other tenant they do so during one.

**DR-16. What stays of a deleted business.**
- receipts, with empty working copies;
- money: the plan, invoice, checkout and wallet records, for 7 years, for tax and disputes;
- proof of consent to a text-back, for 4 years, the time in which a person in the United States can sue over
  a text;
- the rows these three point at, without any text: a contact, a call, the wording version it heard, a
  delivery and its event;
- the tenant row and the deletion request.

A tester code that the business used stays used and names it by ID, as `tenant_plans.tester_code_id` names the
code. Neither holds an address by then. An unused code belongs to no business, so no deletion reaches it, even
when it was made for somebody who owns one: its address goes on the day PL-29 says.

### Everything else

**DR-17. Periods.** Unless an owner deletes earlier. Each is a default in the worker's settings, so the
owner of the hub can change it later.

| What | Period | Then | State |
|---|---|---|---|
| Customer records (contacts, bookings, deals, requests, replies, calls) | while the business uses the hub | nothing by itself | this contract |
| Working copies of actions, events, delivery and webhook bodies | 90 days | emptied (DR-3), with the exceptions below | this contract, closes ZSB-64 |
| Received email that matched nobody, or was rejected | 90 days | text erased (`inbound-email.md` IE-35) | contracted there |
| Transcripts; uploaded audio | 90 days; 30 days | deleted (`transcription.md` X-8) | contracted there |
| Voicemail audio at Twilio | 30 days | deleted (`twilio.md` T-13) | contracted there |
| Company details found by research, not applied | their expiry | deleted (`enrichment.md` E-15) | built |
| Uploaded price lists and menus (PDF) | 30 days | deleted (`document-intake.md`) | built |
| Token usage rows | 30 days | deleted (`hub-access.md`) | built |
| Image versions nobody approved | their expiry | deleted (`image-port.md`) | built |
| Sign-in users who asked to sign up and never used their link | 30 days | deleted (`sign-up.md` SU-4) | this contract |
| The address that an unused tester code is bound to | until the code is used or revoked, or 30 days after it expires | erased (`plans.md` PL-29) | contracted there |
| Request nonces, rate-limit buckets, provider push notices | hours to days | deleted | built |
| Money records; proof of consent | 7 years; 4 years after the text | deleted | nothing is old enough before 2030, so not planned yet |

Three things are still read after 90 days, so age alone does not empty them: the draft of an order reply
that still has its text (Shopify names the order when it asks for an erasure, C-34), the request that
applied a setup template, and a message send that no worker has taken yet. A repeated click on an
unsubscribe link answers that it is done, whatever its age.

**DR-18. Every table has a class.** The inventory below exists in code too, as one list that names each
table of the `public` schema and what a deletion does to it. A test compares the list with the database's
own catalog, so a new table fails the build until somebody decides. A second test deletes a customer who has
a row in every table that can hold one, and then searches every row of every table for the name, the
address, the number and the words they wrote. It finds them only where DR-10 says.

**DR-19. No text in the trace.** The request, the receipts, the outbox events, errors and log lines of a
deletion hold IDs, counts and fixed words. The one exception is the address list of DR-11, in a column that
only the worker can read, until the last pass. A log line says which step failed, never for whom.

**DR-20. Off by default.** The worker (`ERASURE_WORKER=on`) and the API routes (`ERASURES=on`) are off until
set. With the routes off they answer 404 and the screens show nothing.

## Inventory

All 110 tables of the `public` schema on 2026-12-24, and `tester_codes`, which `plans.md` PL-29 adds: 111, by
what they hold about people. "Erased" means that the text becomes `[erased]`, null or "Deleted customer" and the
row stays. Every row of a tenant table that is
not named under DR-16 is deleted with the business.

### Customers

| Table | Holds about a person | When the customer is deleted |
|---|---|---|
| `crm_contacts` | name, email, phone | erased; `erased_at` set (DR-8) |
| `crm_contact_consent`, `crm_contact_profile` | consent per channel and its source; company details | deleted |
| `enrichment_requests`, `enrichment_results` | company domain; details found | deleted; money held for a lookup that is still open is released |
| `source_records` | where a detail came from, in the words of whoever stored it | deleted for the contact and for its deals, bookings and requests |
| `crm_deals` | a title the owner typed | title erased; value, stage and dates stay |
| `bookings`, `booking_contacts` | cancel reason; which contact | reason erased; time, state and link stay |
| `intake_items` | name, email, phone, notes from the website | erased; time, kind and state stay |
| `intake_item_consent` | the consent text shown, and the choice | stays: it names nobody |
| `inbox_replies` | subject and body, drafts too | erased; drafts discarded |
| `inbound_emails` | sender, subject, text, attachment names | deleted: every row from the customer's addresses, except one that is linked to another contact |
| `voice_calls` | the caller's number | number erased |
| `voicemails` | the caller's number; the recording's ID at Twilio | number erased; the recording is due for deletion at once |
| `voice_textback_consents` | number, words shown, time | stays (DR-10) |
| `transcription_jobs`, `transcripts` | what was said | transcript of a voicemail deleted; the job stays: IDs and codes |
| `suppressions` | address or number to leave alone | stays (DR-10) |
| `outreach_prospects`, `outreach_sends` | name, email, company, opening line; subject and body sent | erased; the prospect is stopped |
| `outreach_inbound_events` | mailbox message IDs and a kind | stays: IDs only |

### Messages and actions

| Table | Holds about a person | When the customer is deleted |
|---|---|---|
| `actions` | receipt: nothing. Working copy: anything that was sent in | working copy erased (DR-3) |
| `outbox` | a copy of the action's result | erased; an event nobody took yet is closed |
| `approvals` | the proposed action, its summary, the owner's notes | erased; an open one is revoked |
| `message_deliveries` | address, subject, body, the request to the provider, last error | erased; one not sent yet ends unsent (DR-8) |
| `webhook_deliveries` | the body sent to the owner's own system | erased; one not sent yet ends unsent |
| `message_delivery_attempts`, `webhook_delivery_attempts`, `webhook_ingest_marks`, `sms_status_events` | IDs, codes, times | stays |
| `approval_alerts` | IDs, a state | goes with the approval row that is replaced (DR-4) |

### Agents

| Table | Holds about a person | When the customer is deleted |
|---|---|---|
| `agent_model_calls` | nothing: model, tokens, cost and the ID of the request. What was asked and what the model answered are not stored | stays |
| `agent_runs`, `agent_decisions`, `agent_followups`, `agent_tasks`, `agent_send_holds` | IDs, fixed words, counts | stays |
| `agent_settings`, `agent_stops`, `agent_global_switch` | settings; a note on a stop | stays: the business's or operator's own |
| `browser_runs`, `browser_run_events`, `browser_run_artifacts`, `browser_targets`, `browser_task_settings`, `browser_credentials` | supplier pages and invoice files; a reference to a password, never the password | stays |

### The business and its team

| Table | Holds | When the customer is deleted |
|---|---|---|
| `tenants`, `tenant_members`, `tenant_setups`, `business_profiles` | business name, team emails and roles, address, hours | stays |
| `booking_pages`, `booking_page_disclosures`, `booking_page_resources`, `booking_resources`, `booking_external_blocks` | opening hours, consent wording, busy times without titles | stays |
| `crm_pipelines`, `crm_stages`, `message_templates`, `message_template_revisions` | names and wording the owner chose | stays |
| `sites`, `site_hosts`, `site_pointers`, `site_releases`, `site_release_files`, `site_activations`, `media_assets`, `image_variants` | the public site and its pictures | stays (Known limits) |
| `catalog_items`, `knowledge_entries`, `document_intake_jobs`, `document_intake_rows` | products, prices, facts | stays |
| `home_briefings`, `alert_devices` | counts; the push address of an owner's phone | stays |
| `automation_tokens`, `automation_token_sites`, `automation_token_usage`, `webhook_endpoints` | token names, scopes, counts, a URL | stays |
| `sms_numbers`, `voice_numbers`, `voice_textback_disclosures`, `inbound_email_addresses` | the business's own numbers, addresses and wording | stays |

### Connections

| Table | Holds | When the customer is deleted |
|---|---|---|
| `connections`, `connection_attempts`, `calendar_connections`, `outreach_mailboxes`, `outreach_campaigns`, `outreach_campaign_steps`, `outreach_campaign_mailboxes` | account labels, sealed tokens, campaign wording | stays |
| `calendar_pushes` | IDs; the calendar event has a fixed title and no customer name | stays |
| `shopify_claims`, `shopify_installs`, `shopify_locks`, `shopify_webhook_events` | store name and domain, sealed tokens | stays; removed by Shopify's own request (C-24) |

### Money

| Table | Holds | When the customer is deleted |
|---|---|---|
| `plan_checkouts`, `plan_invoices`, `plan_subscriptions`, `tenant_plans` | plan, amounts, Stripe IDs | stays, also after the business is deleted (DR-16) |
| `wallets`, `wallet_ledger`, `wallet_reservations`, `wallet_topups`, `wallet_billing_events` | amounts, IDs, an operator's note | the same |
| `tester_codes` | the hash of a code; the email of the person it was made for, until it is used, revoked or 30 days past its expiry; operators' names; the ID of the business that used it. No tenant until then | stays, also after the business is deleted (DR-16) |
| `stripe_events` | whole messages from Stripe about the owner's billing and the agency's own sales, with a payer's name, email and address; an error text. No tenant | stays (Known limits) |

### Running the service (no tenant)

`calendar_push_notifications`, `connector_request_nonces`, `cron_alerts`, `rate_limit_buckets`,
`rate_limit_receipts` and `runner_heartbeats` hold job names, hashes, times and, for a failed job, a short
error text. They are for the operator, and all but the last alert of a job have their own short periods.

### Outside the database

| Where | What | When a customer is deleted | When the business is deleted |
|---|---|---|---|
| Site and media storage | pages, pictures, uploaded price lists | stays | deleted (DR-15) |
| Supabase Auth | sign-in users of members | no customer is one | deleted |
| Database backups | everything, as it was | stay until they age out (Known limits) | the same |
| Resend, Twilio | messages sent, call and text logs, recordings | recordings only; the rest ages out there | the same |
| The model provider | the text of a request while it answers | under that provider's terms | the same |
| The owner's mailbox, calendar, store, webhook receivers and export files | what they received | the owner's own to delete | the same |
| Server logs | IDs, codes and times | hold no text | the same |

## Data model

One migration for DR-2, DR-3 and the request; one for deleting a business. Free timestamps are chosen when
they are written.

- `actions` gets `text_erased_at` and the guard of DR-2.
- `crm_contacts` gets `erased_at` and a guard: a row with it set never changes.
- `erasure_requests`: `tenant_id`, `id`, `scope` (`customer` or `business`), `contact_id` (set exactly for a
  customer), `status` (`waiting`, `erasing`, `finished`, `cancelled`, `stopped`), `requested_by`,
  `requested_at`, `due_at`, `cancelled_by`, `cancelled_at`, `first_pass_at`, `finished_at`, `stop_reason`,
  `counts`, `addresses` and `user_ids` (DR-11, DR-15; null again once finished, and not readable by the
  API's login), and the lease columns of the other workers. At most one open request per contact and one per
  business. Forced RLS. The API's login can read its tenant's rows, insert a waiting one and cancel a
  waiting one. It can do nothing else.

## Slices

Each is one small pull request, in this order.

1. This contract.
2. The receipt guard, the request table, the three owner actions with their permission, and the API routes.
3. The eraser and the worker for one customer, with the tests of DR-18. It revises `inbox-home.md` I-4
   (DR-4), `booking-customer.md` BC-7 (the link to the contact stays) and `inbound-email.md` IE-35 (received
   email of a deleted customer goes with the rest, so the hand-run delete is not needed).
4. The worker for a whole business.
5. The screens: the confirm card on a contact, the account page and the notice.
6. The 90 days for working copies, and the sweep of unused sign-ups.

## Tests

| ID | Case |
|---|---|
| DR-2 | As the service role and as the table's owner: update of each receipt column and word, delete, truncate; all refused. Erasing a working copy succeeds, and the log entry is equal before and after, field by field, except the standing of an approval that was open |
| DR-3 | Nested, unknown and hostile shapes; a key with an address in it; a repeat of an erased request gets 409 and does not run; C-24 and C-34 still erase |
| DR-5, DR-6 | Two owners at once give one request; cancel against a worker that is claiming it; staff, a token, an agent and an approval are refused; an owner who lost the role is refused on a replay |
| Tenants | With two tenants, under the runtime role: neither sees, asks for, or cancels the other's. The same customer in both is erased in one only |
| DR-7 | A shared phone number, an older address, the business's own address in a reply, an unmatched email and one linked to somebody else, a request waiting for review |
| DR-10 | A stored "no" and a past marketing message end up on the list; the old unsubscribe link answers |
| DR-8, DR-18 | After the deletion the customer's text is nowhere: replies, drafts, model call records, deliveries, events, approvals, working copies. The log lists the same actions in the same words |
| DR-11 | A draft, a call and a delivery that commit during the first pass are gone after the second; the addresses are cleared; a crash after each step, then a repeat |
| DR-14, DR-15 | Every reason to stop; a business on a lapsed plan; a member whose email belongs to another tenant's user; a crash after every step; the neighbour tenant's row counts are unchanged; a delete outside a running deletion is refused |
| DR-16 | What is left of a deleted business is exactly the list, with no text in it |

## Known limits

- **Words about the customer in somebody else's record.** A company fact, another customer's note, a page of
  the site, a picture, a stop note or the transcript of a recording that the owner uploaded can name them.
  The owner has to look for those. The confirm card says so.
- **A message that is already on its way still arrives**, as in C-34. The worker cannot take back a request
  to a provider.
- **Stripe's messages.** `stripe_events` is kept whole and names no tenant, so no deletion here reaches it.
  It is about people who paid, never about a tenant's customers. Emptying old ones is a job for `stripe.md`.
- **Backups.** They keep deleted data until they age out. Before a restore, the operator lists the requests
  finished since that backup and files them again afterwards.
- **Recordings at Twilio** go with the daily job of T-13, which is not built yet. Until then the receipt
  counts the recordings that wait for it.
- **Phone numbers and store accounts at other companies** are not closed by DR-15. The operator releases a
  number.
- **Rows sent to an owner's own system** by a webhook, and files an owner exported, are out of reach.
- **An address nobody linked.** If no record ties an old address to the contact, rows under it are not
  found.
