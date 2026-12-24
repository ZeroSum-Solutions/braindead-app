# Industry templates

Status: contract, revision 7 (2026-12-24, ZSB-26). Revision 5 adds the `general` template and the facts an
owner confirms with it (IT-12), under the plan `docs/plans/2026-12-23-cloud-run.md`; Go live
(IT-13) is still owed. Revisions 6 and 7 apply the outside review of the phone screen (IT-7). Approved by delegation: the owner asked for an autonomous
overnight build "suitable for all of the 4 starting industries" (2026-11-07) after naming them on
2026-11-06; the owner confirms or revises this file on review. Code follows this file; a change to a
numbered rule needs a new revision first. Revision 2 applies the spec review by GPT-6.1 Sol and
Gemini 4 Argon (both returned 7 BLOCK on revision 1); revision 3 applies Grok's advisory review of
revision 2; revision 4 applies the four-model escalation audit of the branch (see "Changes").

Scope: a new business picks what kind of business it is, and the Hub sets up its operating system
for that kind: a sales pipeline with the right stages, one bookable appointment type with
sensible hours, a public booking page, reminder and review-request wording, and the connections
worth making first. Five templates ship: jewelry (custom and bridal work), ceramics and other
crafts (commissions), AI and business agencies, gyms and personal trainers (winning new clients
and booking their first session), and `general` for every other business. The first four are the
industry templates. `general` also asks who the business is (IT-12). One owner action applies a
template; it is fast, idempotent and runs in one transaction. It leaves the booking page off line; the
owner takes it live from `/setup` (IT-11) and can create deals from the dashboard. An owner-run script
creates a tenant and its first owner, so Zero Sum Solutions becomes tenant 1 and the owner picks the
agency template on first sign-in.

Out of scope: editing a template after it is applied, switching templates, editing resource
hours or adding closures (later revision), several appointment types per business (needs shared
capacity, later revision), custom fields or tags, marketing campaigns (consent-controlled
review requests are in scope), products or catalog seeding, memberships, classes or recurring
bookings, agent auto-enable (agents stay off until the owner turns them on), brand profiles,
sample contacts or deals in a real tenant, changing the demo seed (`seed:demo` keeps its own
data), and any vertical integration beyond the connections catalog (`connections.md`).

## Evidence and decisions

- the owner, 2026-11-06 (`~/Inbox/plans/_unassigned/2026-11/2026-11-06-hub-architecture-decision.md`,
  "the owner's decisions"): curate the OS to the business to reduce decision fatigue; first goal is
  making the client money; scale to thousands of businesses, so every per-tenant step must be
  cheap; first verticals jewelry, ceramics and other crafts, AI/business agencies (Zero Sum is
  tenant 1), gyms and personal trainers.
- Inventory 2026-11-07: no tenant has a type; there is no tenant-creation flow and no first-run
  screen; pipelines, stages, booking resources and booking pages are written only by the demo
  seed, never by an action; the runtime role has SELECT only on those tables; no action publishes
  a booking page; fresh business profiles have a NULL time zone; `crm.deal.create` exists in core
  and the API but the dashboard has no way to call it; the dashboard depends on `@zs/contracts`
  only.
- Booking locks and the overlap constraint are per resource, so two resources for one person can
  be double-booked. Revision 2 ships exactly one resource per template.
- ZSB-26 (2026-12-24): a business outside the four industries has no path, and a new owner needs one
  useful flow. Go live is one atomic step (ADR 0003), so a template never publishes the booking page.
- Decided (driver): templates are code, not rows, and live in `@zs/contracts` so the API and the
  dashboard read one copy. A catalog read costs nothing per tenant; a template change ships as a
  reviewed diff with a version bump.

## Numbered rules

- **IT-1 Catalog.** `packages/contracts/src/templates/industry.ts` exports `INDUSTRY_TEMPLATES`, a
  frozen record keyed by template id: `jewelry`, `crafts`, `agency`, `fitness`, `general`, and a zod schema
  that a test runs over every template. Each template has `id`, `version` (integer >= 1),
  `label`, `summary` (one sentence an owner reads), `pipeline { name, stages[] }`, `resource`
  (one), `bookingPage { title, description, disclosureText }`, `messages` (one per recommended
  agent), `recommendedConnections` and `recommendedAgents`. Schema rules: 3..8 stages, exactly
  one `won` and one `lost`, the last two in the order won, lost; the resource's weekly hours,
  slot length, step, buffers, notice and horizon pass the existing booking-resource validation;
  each message passes `parseTemplateDraft` for its agent kind; recommended connections come from
  the connections catalog ids or `google_calendar`.

- **IT-2 Contents.** Contents since revision 2, `general` since revision 5 (wording may be polished in
  code; structure may not change without a revision):

  | Template | Pipeline (stages; won, lost) | Resource (slot minutes) | Booking page title |
  |---|---|---|---|
  | jewelry | "Custom & bridal": Inquiry, Consultation, Design approved, Deposit paid, In production; Delivered, Lost | Consultation (45) | Book a consultation |
  | crafts | "Commissions": Inquiry, Quote sent, Deposit paid, In the studio; Delivered, Lost | Studio visit (30) | Visit the studio |
  | agency | "Client pipeline": Lead, Discovery call, Proposal sent, Negotiation; Won, Lost | Discovery call (30) | Book a discovery call |
  | fitness | "New clients": Lead, Intro booked, Intro done, Offer made; Signed up, Lost | Free intro session (30) | Book a free intro |
  | general | "Customers": New inquiry, In conversation, Offer made; Won, Lost | Appointment (30) | Book an appointment |

  Hours: jewelry and crafts Monday to Friday 09:00 to 17:00 and Saturday 10:00 to 16:00; agency
  Monday to Friday 09:00 to 17:00; fitness Monday to Friday 06:00 to 20:00 and Saturday 08:00 to
  14:00; general the opening hours the owner confirms (IT-12). IT-1 needs weekly hours in every catalog
  entry, so general carries Monday to Friday 09:00 to 17:00 as a placeholder: no screen shows it as the
  owner's hours and no apply stores it. Slot step 15 minutes for all. Buffers 0 before and 15 after for
  jewelry, crafts and fitness; 0 and 0 for agency and general. Minimum notice 12 hours (fitness 2
  hours); horizon 60 days.
  Page descriptions promise nothing the Hub does not send: jewelry and crafts "In person at our
  studio. We confirm the details by email."; agency "A video call. We confirm the details by
  email."; fitness "At the gym. Wear training clothes. We confirm the details by email."; general "We
  confirm the details by email."
  Disclosure text is non-empty. Messages, each with an email subject and the business display-name
  placeholder that `parseTemplateDraft` accepts: `appointment_reminder` by email 24 hours before;
  `review_request` (jewelry, crafts, fitness only) by email 24 hours after an appointment the owner marked completed (`booking.md` B-43), worded
  about the visit, not a delivered product, with the consent purpose the review-request kind
  already requires. Labels and summaries in code keep jewelry and crafts to custom, bridal and
  commission work and fitness to winning a client and booking a first session. Recommended
  connections: jewelry and crafts `shopify` then
  `google_calendar`; agency, fitness and general `google_calendar`. Recommended agents:
  `appointment_reminder` for all; `review_request` for jewelry, crafts and fitness.

- **IT-3 Setup record.** Migration adds `public.tenant_setups` (`tenant_id` PK and FK to tenants,
  `template_id text NOT NULL` checked against the template ids, `template_version integer NOT NULL
  CHECK (template_version >= 1)`, `action_id uuid NOT NULL` FK `(tenant_id, action_id)` to
  `actions` `DEFERRABLE INITIALLY DEFERRED` (the action row is written after the handler),
  `pipeline_id`, `resource_id`, `booking_page_id` (uuid NOT NULL, tenant-scoped FKs), `applied_at
  timestamptz NOT NULL`). The fixture seeder inserts the `actions` row before this one. No FK to `tenant_members`, so removing a member
  stays possible. RLS forced; `authenticated` may SELECT its tenant's row and INSERT it;
  `service_role` may SELECT and INSERT (fixtures); nobody may UPDATE or DELETE. The table joins
  `packages/db/test/tenant-tables.ts` with valid fixture values and gets a two-tenant test under
  the runtime role: tenant B cannot read, insert for, or reference tenant A, and UPDATE and
  DELETE fail for runtime and service. The check held four ids until revision 5; a new migration
  replaces it with the five and changes no row, no grant and no policy. A test keeps the check and the
  catalog's ids equal.

- **IT-4 Apply action.** `tenant.template.apply { templateId, timeZone, facts? }` is a member action
  through the dispatcher, permission `business` (owners only; staff get 403), idempotency key
  `template:<templateId>` reserved by the server (`template:` joins `SERVER_IDEMPOTENCY_PREFIXES`)
  and listed in `NEVER_APPROVED_ACTIONS`. Order: authorize (owner), validate the template id
  (404) and the IANA `timeZone` (422 `invalid_time_zone`), read the setup row (replay or 409), and
  only then reserve the key, so a staff call or a bad id never stores the key. Owner first: staff
  get 403 whatever else is wrong with the request. The zone is read without the spaces around it. The handler repeats the checks that guard the
  writes (the server's `template:<templateId>` key, a zone PostgreSQL knows, no setup row yet),
  so a direct dispatch cannot skip them. In one transaction
  it: writes the confirmed zone to the business profile (the owner confirmed it on the preview;
  a zero-row update aborts); inserts the setup row with the created ids, the pipeline and its
  stages, the resource in that zone, the booking page unpublished with its resource link (the
  existing disclosure trigger writes the first disclosure version), and, for each recommended
  agent whose message template the tenant lacks, the template and its first revision in one
  `ON CONFLICT DO NOTHING` statement with no standing approval; then writes the action and an
  outbox event `tenant.template.applied` (not a send) like every action. It never overwrites or
  deletes an existing pipeline, resource, page or message template: it adds its own pipeline, resource
  and page beside them, and leaves out a message the tenant already has. On the business profile it
  writes the confirmed zone and, for `general`, the confirmed facts (IT-12), and nothing else. The migration names each grant to `authenticated` under the existing forced
  tenant RLS: INSERT on `crm_pipelines`, `crm_stages`, `booking_resources`, `booking_pages`,
  `booking_page_resources`, `booking_page_disclosures` (if the trigger runs as invoker),
  `message_templates`, `message_template_revisions`, `tenant_setups`; UPDATE (`time_zone`) on
  `business_profiles` and UPDATE (`published`) on `booking_pages`, each with a tenant UPDATE
  policy. Idempotency uniqueness is per `(tenant_id, key)`.
  Replays: the API reads the setup row before dispatch. Same template already applied: 200 with
  `replayed: true` and the stored result, for any owner, with no new rows. Different template:
  409 `template_already_applied`. A concurrent second apply that loses (PK violation or the
  dispatcher's binding mismatch on this key) re-reads after the winner commits and gets the same
  answers, with no second action or outbox row. For `general` a replay must also carry the same facts
  (IT-12).

- **IT-5 Efficiency.** The apply handler issues at most 10 `tx.query` calls of its own (counted
  inside the handler, excluding the dispatcher's calls and transaction scaffolding; the handler's
  own IT-4 checks count), whatever the
  number of stages or messages (multi-row inserts), and reads no catalog rows from the database.
  The facts of `general` do not raise the limit: the handler is at 10 before this revision, so the zone
  check and the setup-row check become one statement, which pays for the profile lock.
  A test counts them; that count is the gate. A timing test applies all five templates to five
  fresh tenants after one warm-up apply and reports the time; it fails only above 10 seconds, so
  a slow CI runner cannot flake it.

- **IT-6 Read.** `GET /v1/setup` returns `{ applied: null | { templateId, templateVersion,
  appliedAt, pipelineId, resourceId, bookingPageId, bookingPageTitle, bookingUrl | null,
  published }, timeZone: string | null, templates: [preview] }` for any member (`published` and
  the page fields are read from the page row; `bookingUrl` is the page's public address, so staff
  can open it without the owner-only page list, and is null where the server has no public base
  URL), where each preview is resolved: pipeline name and stages, the resource with its hours,
  step, buffers, notice and horizon, booking page title, description and disclosure text, message
  subjects and timing, recommended connections and agents. `POST /v1/setup/apply { templateId,
  timeZone, facts? }` runs IT-4. `setup` joins both the single-segment and multi-segment route lists
  in the dashboard API proxy.
  Dashboards built before revision 5 refuse a whole answer that names an id they do not know, and the
  API and the dashboard deploy on their own. So the `general` preview is in `templates` only when the
  request says `?general=1`. `applied` always tells the truth, so an older dashboard refuses the whole
  setup answer once its tenant applied `general`. **Deploy order:** the migration, then a dashboard that
  knows `general` (one built from revision 5), then the API. Nobody applies `general` before that dashboard
  is live. A tab opened before the deploy must be reloaded once its tenant applied `general`.

- **IT-7 Dashboard first run.** `/setup` shows the templates as cards, `general` last (label, summary, stage
  list, appointment type and hours, booking page title, recommended connections). The owner picks
  one, sees the full resolved preview, confirms or changes the time zone (prefilled from the
  profile, else the browser), and confirms; on success the dashboard goes to Home. While the
  tenant has no setup row, Home shows one line linking to `/setup` for owners and "Your owner
  hasn't finished setup yet" for staff. Staff see `/setup` read-only. After apply, `/setup` shows
  the applied template, the booking page title, its live or off-line state and the IT-11
  toggle (disabled for staff), the page link while the page is live (title and link come from
  `GET /v1/setup`, so staff see them too), a note unless the template's calendar has an active
  Google Calendar connection (a connection that needs a reconnect counts as not connected; the
  note says to keep the page off line or watch for clashes),
  each recommended agent linked to its Agents settings with "Sending stays off until you approve
  the wording", and links to Calendar, Customers and Connections. Owners keep a permanent link to
  `/setup` in the account or settings navigation.
  The demo adapter supports both states. Copy follows the dashboard's existing plain style.
  The `general` card shows no hours; it says the owner gives them. Choosing it opens one phone screen
  that asks for the business name, what it does, its services, its opening hours and the time zone,
  prefilled from the profile (`GET /v1/business`). Each open day has its own opening and closing time.
  No time is made up: a day turned on starts with the times of the day the owner edited last, or blank
  when there are none (the Settings form always starts blank, BP-16). A second
  step shows the result to confirm: the facts as they will be saved, the bookable hours, the pipeline,
  the appointment type, the booking page and that it starts off line, and the reminder. It says that the
  facts replace what Settings holds and, when the name changes, that a booking page that is live already
  shows the new name at once. Going back keeps what was typed. After `stale_revision` the screen
  loads the profile again, keeps what the owner typed, shows the newly saved value under each field where
  the two differ, and waits for a new confirm (the Settings form drops the draft instead, BP-7).
  While the dashboard cannot read every saved fact (`factsUnavailable`), the form does not open. If the facts
  were saved again while it was open and cannot all be read, it cannot be confirmed. So it replaces nothing
  the owner has not seen. Another tab can sign in to another company at any time. Then the dashboard's
  server refuses every request of this tab, also the second ask after a lost answer, so no setup lands in the
  other company. The tab drops what it holds and says so (`apps/dashboard/README.md`, "Session").
  After a lost answer the `general` form says that it does not know whether the business was set up, until
  an answer comes.

- **IT-8 Recommended connections.** After apply, the connections screen lists the template's
  recommended connections first, in template order, with a "Recommended for <label>" line. A
  recommended id that the catalog does not offer in this environment is left out. Nothing
  connects automatically. The screen waits for the setup read before it orders the cards; when
  that read fails, the cards keep their default order with no recommended lines.

- **IT-9 Owner-run tenant creation.** `pnpm --filter @zs/api tenant:create --key <slug> --name
  <name> --owner-email <email> [--time-zone <zone>] [--dry-run]` (local) and
  `db:hosted-tenant-create` (hosted; adds `--apply --backup <file> --receipt <file>` and the
  checked target and runtime connections of `hosted-provision-owner`) create the tenant row with an
  id derived from `--key`, set the business profile's time zone when given, and provision the
  owner (`provision-owner.ts`, pending until first sign-in). They do not apply a template: the
  owner does that at `/setup` after first sign-in. Each phase checks what exists, so a rerun
  resumes and replays. `--key` matches `^[a-z0-9][a-z0-9-]{2,39}$`. A rerun
  with the same key but a different name, owner email or time zone refuses before writing
  anything, including a run that stopped between phases (the intended owner email is stored with
  the tenant in the first phase). It also refuses, before any write, when the owner email's user
  already holds another tenant's claim or the email has a membership on another tenant (a user has
  one tenant claim: a platform limit); `--dry-run` reports the same refusal. Two runs never
  overlap on the same key or the same normalized owner email: one dedicated connection holds a
  session lock on each for the whole run and releases both at the end, and the claim and the
  memberships are read again under the locks. The owner is bound by rerunning `tenant:create` (or
  `provision-owner`) after the owner's auth user exists, as before; no sign-in binding is added. A
  test reruns after the user exists and then applies. `--dry-run` prints the plan and writes
  nothing. Agents run it locally only; the hosted run is owner-run.

- **IT-10 Deals from the dashboard.** A customer's page gets "New deal" (title, optional value),
  which calls the existing `crm.deal.create` path into the first stage that is neither won nor
  lost of the template's pipeline; the button is disabled while the tenant has no pipeline or no
  open stage, with its own reason for each. The button waits for a successful setup read: while it
  is pending the button is busy, and when it failed the dialog says so and no pipeline is guessed.
  The business's first pipeline stands in only when setup says no template was applied. A value
  needs the business's currency or one the owner picks. If the deal is created but its value is
  not saved, the dialog stays open and a retry saves the value only. Existing stage moves then
  take it to won or lost.

- **IT-11 Booking page on and off.** `booking.page.set_published { pageId, published }` is an
  owner action (permission `business`) that changes only `published` on one page of the caller's tenant: 404 when no such page (after the
  owner check), and when the page already has the requested value, 200 with `changed: false` and
  no change. `replayed: true` is only for an Idempotency-Key replay of the same request.
  `/setup` after apply shows the toggle. The page's title and description are edited afterwards
  with `booking.page.update` (`public-intake.md` P-24), which never touches `published`. This switch is
  the interim way to take a page live, for all five templates, until Go live replaces it (IT-13).

- **IT-12 Confirmed facts.** `general` needs `facts { expectedRevision, displayName, description,
  services, hours }`, in the shapes of `business-profile.md` BP-2, BP-13, BP-14 and BP-16. All are
  required: at least one service, and at least one open day. Each open day must hold one appointment on
  the slot grid (starts fall on multiples of the slot step), so no open day lacks a bookable time. An
  industry template refuses `facts`. A wrong shape is 400 `ValidationFailed` with the field's path
  (`facts.hours.mon`), after the owner check and before every other check of IT-4. An unknown template
  id stays 404.
  The one IT-4 transaction then also:
  - locks the profile row, then reads the setup row in a later statement, then compares
    `expectedRevision` as BP-7 does: 409 `stale_revision` with `currentRevision`, no writes and no stored
    key. In this order, the loser of a race with another template hears `template_already_applied`. Every
    template takes the lock first;
  - saves the name, description, services, hours and time zone in one update that raises the revision
    once, with BP-19's mark, in the acting owner's name, on each value that changed. The industry
    templates keep writing the zone without a mark. `business.profile.update` and this action share one
    writer;
  - builds the resource's weekly hours from the confirmed opening hours. That is a copy made once: a
    later change of the opening hours in Settings does not move the bookable hours.

  The same facts are the same name, description, services in the same order, hours and time zone, after
  trimming. `expectedRevision` does not count, because the first apply raised it. A replay with the same
  facts answers as IT-4 says, for any owner. A replay with different facts is 409 `setup_facts_differ`
  and changes nothing, also for the loser of a race (never `plan_limit`, `plans.md` PL-27); the owner
  edits facts in Settings. The comparison reads the stored action, so `tenant_setups` gains no column. The name, description,
  services and hours stay in the action's payload: they are in no result, event or log. The time zone
  stays in the result and the event, as for every template.

- **IT-13 What Go live still owes.** No template publishes anything. ADR 0003 makes publishing one
  tap on one exact release. ZSB-70 holds the first run that ends in that tap (`docs/direction.md`), and
  ZSB-71 the tenant's one open release (`portal-integration.md` PI-13). No contract defines the publish
  action yet. Until these exist, ZSB-26 stays open:
  1. a contract for the publish action, and the ticket that owns it;
  2. that one open release, built by the server: the booking page first, the site and AEO files when the
     tenant has them, with one digest over all a visitor sees (business name, page title and description, disclosure,
     appointment name, length, zone and hours);
  3. one owner-only action that locks the page and the site, builds the digest again, refuses a stale
     one, and publishes everything or nothing;
  4. a check that the public page answers before the app says "live";
  5. the card with its preview and the Google Calendar clash note, and no more turning a page on with the
     IT-11 switch (turning one off stays);
  6. a Playwright run at 390x844 from a fresh tenant through `general` and Go live to the public page.

  Until the tenant has a published booking page, an approved reminder with `{booking_link}` in its text is
  skipped as `no_link`, and the plan page can show `missing_setup` (`plans.md` PL-26).

## Acceptance

1. Catalog test: all five templates pass the IT-1 schema; ids, versions and IT-2 contents match.
2. For each template, on a fresh local tenant through the API: apply succeeds as the owner with a
   time zone; the public page is 404 until IT-11 takes it live; then, on dates after the minimum
   notice and inside 60 days, it lists a weekday slot at the opening time, the Saturday opening
   slot where the template has Saturday hours (jewelry and crafts 10:00, fitness 08:00), and no
   slot outside the hours (for `general`, the confirmed hours); it shows the template's disclosure; a
   booking commits and a second one at slot end plus buffer commits; a deal created through IT-10's path moves through every open
   stage to the stage flagged won; each recommended message template renders with the business's display name
   (rendering only; sending still needs the owner's standing approval).
3. Apply twice replays (no new rows); a second owner's apply of the same template replays; two
   concurrent applies leave one setup, one action and one outbox group; a different template
   answers 409; staff get 403 and an unknown id 404, and neither stores the key; an invalid zone
   422 with no writes; another member action cannot reserve a `template:` key; tenant B's apply
   does not replay tenant A's; an existing pipeline, resource and page survive apply; the IT-3
   isolation tests pass.
4. IT-5 query-count and timing tests pass.
5. IT-11: on makes the public page answer; off makes it 404; the same value again is a 200 with
   `changed: false` (`replayed: true` only for the same Idempotency-Key); another tenant's page id
   404; staff get 403 whatever the page id or body.
6. Dashboard tests: `/setup` renders five cards, the preview shows hours and time zone, the
   confirm flow applies and lands on Home, the Home line shows only before setup, the staff view
   is read-only, recommended connections are ordered (IT-8), "New deal" creates a deal, the page
   toggle works. A Playwright demo run completes setup for each template.
7. `tenant:create --dry-run` prints the plan; a local run creates "Zero Sum Solutions" (key
   `zero-sum`) with a pending owner; a rerun replays; a rerun with another owner email, name or
   zone refuses, also after an interrupted run; a bad key is refused; an email whose user holds
   another tenant's claim, or that has a membership elsewhere, is refused before any write; runs
   with the same email and different keys, or the same key and different emails, leave one
   tenant; after the owner's user exists, a rerun binds it and the owner applies `agency`.
8. `pnpm -r typecheck` and every touched package's suite pass; CI is green on the PR.
9. IT-12, on a tenant whose owner already saved a tone and a policy: one apply of `general` saves the name,
   description, services, hours and zone with the owner's marks and one revision, keeps the tone, the policy and
   their marks, renames the tenant, and leaves the page off line; its slots follow the confirmed hours, also for a day that closes
   at 24:00. Missing facts, facts on an industry template, no service, no open day and a day too short
   for one appointment are 400 with their paths and write nothing. A stale revision is 409 and writes
   nothing, and the same request with the new revision succeeds. The same facts replay for the same and
   for another owner, also with a newer `expectedRevision`; one different fact or another zone is 409
   `setup_facts_differ`, one after the other and at the same time, with one setup, one action and one
   outbox group. Staff get 403 and another tenant's facts stay as they were. No name, description,
   service or opening time appears in the result or the outbox event.
10. The migration runs on a database that already holds industry setups and on an empty one; `general` is
    refused before it and stored after it, and an unknown id is refused in both.
11. `GET /v1/setup` without `general=1` lists the four industry templates. A Playwright demo run at
    390x844 takes a fresh tenant through the form and the confirm step to an applied setup whose page is
    off line, and the header shows the new name.

## Known limits

- One template per tenant, applied once; one appointment type per tenant; hours cannot be edited
  in the dashboard yet.
- Templates do not create contacts, deals, products, marketing content or agent enablement.
- Only `general` asks for facts; an industry owner fills them in under Settings.
- The confirmed hours are one range per day, so a lunch break or a night shift cannot be entered, and
  after setup the bookable hours can differ from opening hours edited in Settings (IT-12).
- The demo seed keeps its own pipeline and resources.
- The hosted run of `tenant:create` (Zero Sum as tenant 1 in production) is owner-run.
- A wrongly applied setup cannot be undone without a repair script (later revision).
- Public intake has no per-email cap; while Google Calendar is not connected the owner should
  keep the page off line or watch for clashes (the `/setup` note says so).
- Browser coverage is the demo Playwright run per template; the live path is covered at API level.

## Changes

Revision 7: the check of the signed-in company holds for every request of every screen, in the dashboard's
server, instead of only before an apply (IT-7).

Revision 6 (outside review of the phone screen): no form on facts that could not be read, a check of the
signed-in company before each apply, and a sentence about a live booking page (IT-7).

Revision 5 (ZSB-26): the `general` template (IT-2); facts confirmed and applied in the same action, a replay
with different facts refused, bookable hours from the confirmed hours (IT-12); the id check in SQL widened
by a migration (IT-3); `general` listed on request only, so older dashboards keep working (IT-6); one
phone screen and a confirm step (IT-7); what Go live still owes (IT-13).

Revision 4 (four-model escalation audit of the branch): `tenant:create` refuses an owner email
whose user holds another tenant's claim or has a membership elsewhere, serializes on the key and
the normalized email, and stores the intended owner email in its first phase; owner binding stays
the rerun flow; the apply handler repeats the IT-4 guard checks and the owner check runs before
input validation; `set_published` answers 200 `changed: false` for a value the page already has;
`GET /v1/setup` carries the page title and address for staff; New deal waits for setup and keeps
its dialog open on a failed value step; the Google Calendar note shows unless a connection is
active and gives the clash advice; connections wait for setup before ordering; the agency page
disclosure mentions only the appointment email.

Revision 3 (Grok on revision 2): the confirmed zone is written and validated; the setup FK to
`actions` is deferred and the row stores the created ids; the page starts off line and IT-11
publishes it; grants named; message insert skips on conflict; authorize and validate before key
reservation; IT-11 404 and replay rules; staff toggle disabled and a permanent owner `/setup`
link; descriptions promise only what is sent; IT-10 open stage defined; acceptance 2 dates and
Saturday slots; the timing test only reports; `--key` shape and refusals; outbox event named.

Revision 2 (Sol and Argon on revision 1):

One resource per template (cross-type double booking); `timeZone` in apply (NULL profile zone);
runtime grants named; page published at apply plus IT-11 (no publish path existed); IT-10 deal
creation in the dashboard; `tenant:create` keyed by `--key` and no longer applies the template
(a pending owner cannot act); `applied_by` FK replaced by `action_id`; demo seed change dropped;
15-minute step; crafts Saturday hours; message channel, timing and wording; disclosure via the
existing trigger; replay across owners and concurrent applies defined; reserved prefix and
never-approved listing; proxy lists; resolved preview; IT-5 counting boundary; isolation tests
widened; hosted flags.
