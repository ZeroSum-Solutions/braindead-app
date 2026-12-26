# Public sign-up: a new owner gets a tenant without an operator

Status: contract, revision 4 (2026-12-24, backlog B09, ZSB-27). Built in steps: the worker (SU-3 to
SU-7, SU-10), then the API routes and their limits (SU-8, SU-9), then the dashboard (SU-11) once the
general template and `/setup` accept a new owner (`industry-templates.md`). Off by default everywhere
(SU-1). Code follows this file; a change to a numbered rule needs a new revision of this file first.
Revision 4 lets the page make the tenant, and not the request that opens the link (SU-11), and says what
happens when Supabase does not send the email.

Scope: a person with no invitation enters an email address, follows the sign-in link sent to it, and
lands on `/setup` as the owner of a new tenant on the free allowances (`plans.md` PL-27).

Out of scope: opening production (ZSB-33); invite codes and the tester grant (ZSB-69); the general
template, the facts and `/setup` itself (`industry-templates.md`); the company budget (`agents.md`);
sweeping users who never used their link (ZSB-31); passwords and other sign-in providers; the native
app. A link page's own sign-up form (`linkpage.signup`, `public-intake.md`) is unrelated.

## Evidence and decisions

- "Every owner signs up with a verified email and no card" (ADR 0005). PL-27 holds what a tenant
  marked `free_tier` may do: no model-written follow-ups, and a small daily cap on every other model
  call. PL-28 says who may get an AI draft after a sign-up, and that Free gets none.
- The API cannot create a tenant, and stays that way. Its login may read `tenants` only, may not set
  `tenant_members.user_id` and may not write `free_tier`; a session is tied to a tenant by
  `app_metadata.tenant_id`, which only the Supabase Auth admin API can set. The workers project
  already holds both credentials for the Shopify hub (`connections.md` C-21), so sign-up follows that
  shape: the API checks and limits, then asks a worker over a signed request.
- **The tenant is created after the link is used, not before.** One address gets one tenant claim. If
  the form created the tenant, a stranger could take someone else's address by typing it. Opening the
  link creates nothing either: mail scanners open links, so the page it leads to asks for the tenant.
- **Supabase sign-ups stay disabled.** The worker creates the user through the admin API, so the email
  template, the sign-in link (`type=magiclink`) and the hosted Auth settings do not change, apart from the
  hourly email limit (SU-8). Switching sign-up off needs no change in Supabase.
- Sign-in has no limit per email address, on purpose: such a limit lets a stranger lock a customer
  out. Sign-up has one (SU-8), because each new address costs a stored user and an email. It counts in
  its own buckets, so a full sign-up limit never closes the sign-in limiter. The two do share the emails
  that Supabase Auth sends for a project in an hour, which is why sign-up may only use a small part (SU-8).
- `createHub` marks a Shopify tenant free in a second transaction, after the owner is bound. A failure
  between the two leaves a tenant without limits until the next retry. SU-6 closes that gap here.

## Numbered rules

**SU-1. Off by default, and preview only.** Three switches, one per project, each off when unset: the
workers project (`SIGN_UP_WORKER=on`), the API (`SIGN_UP_WORKER_URL` with its secret) and the dashboard
(`DASHBOARD_SIGN_UP=on`). Off, the worker and API routes answer 404 and the dashboard shows no sign-up.
`SIGN_UP_ENV` accepts `preview` only: the worker and the API refuse to start with any other value. On a
production deployment (`VERCEL_ENV=production`) all three stay off whatever else is set, because the two
targets carry the same variable names. Opening production (ZSB-33) changes this rule and those checks
together.

**SU-2. Nothing exists before the email is proven.** Asking to sign up creates at most one Auth user,
with no tenant claim. Following the emailed link proves the address. Only then is a tenant created.

**SU-3. Where the work runs.** The API holds no Auth admin key and no service login. It sends two signed
operations to the workers project, `POST /internal/sign-up/start` and `/internal/sign-up/complete`. The
worker has its own function, switch, signing secret, database URL and pool. It shares the project ref, the
service_role key and the CA certificate with the native Shopify tier.

**SU-4. `start { email }`.** The address goes through the member email rule (ASCII, at most 254
characters, trimmed, lower case) before any Auth call. If a user has it, nothing changes. If not, the
worker creates one with a confirmed address, a random password that nobody receives, and
`app_metadata.origin = "sign_up"`, so that a later sweep can tell a user who never followed the link
from an invited one. Two requests at once for one address leave one user. The answer is the same in
every case. The dashboard then sends the same kind of link as for a sign-in, under SU-8's limits and not
the sign-in limiter's.

**SU-5. `complete { userId, email }`.** The API sends the user of a live, verified session (SU-9). The
worker looks the user up by email again, here and before each write, and stops when the id differs.
Then, in this order:

| The user or the email | Answer | Written |
|---|---|---|
| The user has a tenant claim | `exists` | nothing |
| The claim is empty or no tenant ID (only an operator can have written it) | a failure, logged as `unusable_claim` | nothing |
| A member row in another tenant has this email or user, invited or active | `email_in_use` | nothing |
| Another tenant was started for this email and has no member yet (an operator's run or a Shopify install that stopped halfway) | `email_in_use` | nothing |
| Anything else | `created` | what is missing (SU-6) |

A failure is a 503 with nothing about the person in it, and the same request can be sent again.

**SU-6. What a new tenant has.** Written by the operator script's own function (`createTenant`,
`industry-templates.md` IT-9), so both paths keep the same checks:

1. the tenant, named "My business" until setup names it, and in **the same transaction** its free mark
   (`markSelfSignup`, PL-27). A signed-up tenant is never without limits, not even after a crash;
2. its `business_profiles` row at revision 1, with no time zone (the tenant's insert trigger);
3. the owner's member row, bound to the user;
4. the tenant claim, only once all of that is committed. So a user with a claim has a whole tenant, and
   never needs `complete` again. A claim without a member row would lock the person out for good.

No template, booking page, resource, message or agent is created: setup does that.

**SU-7. Retries and races.** The tenant id is derived from the user id (`su-<user id>`), so one user
can never get two sign-up tenants. `createTenant` holds a lock on the email and on the tenant while it
writes, and repeats SU-5's checks of the claim and the email under it (the check for a tenant that was
only started, just before it inserts its own). When the connection that holds the locks is lost, or does
not answer for two seconds, the run stops before its next write: the tenant, the member row or the
claim. The claim is set under the user's lock, as for the operator script. A run that stopped at any step
is finished by the next one, which keeps the name the tenant has by then and never marks an existing
tenant again. A run goes on when its caller has given up, so a slow one still ends, and the next says
`exists`. A worker runs at most two creations at once per instance, because each holds one connection
for its locks; a third is a 503.

**SU-8. Limits.** Counted in the shared Postgres limiter before the worker is called. Every bucket of a
request is charged together or not at all. A refusal is 429 with `Retry-After`.

| Request | Bucket | Default |
|---|---|---|
| start | the email address | 3 per hour |
| start | the client address (an IPv6 address counts as its /64) | 5 per hour |
| start | everyone together | 20 per hour |
| complete, by a user who has no tenant yet | the user | 10 per day |
| complete, by a user who has no tenant yet | everyone together | 100 per day |

A `start` that the worker does not answer sends no link, so its charge is given back, as in `connections.md`
C-4. That happens at most 40 times an hour for everyone together. After that, or when giving back fails,
the charge stays. So a worker that keeps failing is asked at most 60 times an hour, or twice that around
the end of a window.

The email bucket ignores a `+tag`, and the dots of a Gmail address, so one mailbox cannot ask as many.
The link still goes to the address as typed. Bucket names are stored as hashes only.

Each `start` can cost one email, and Supabase Auth limits the emails of a whole project per hour,
sign-in links included (its default with custom SMTP is 30). The windows are fixed, so around the end of one
up to 40 starts can fall within one hour. Whoever switches sign-up on first sets that limit to at least 40
more than sign-in needs, or sign-ups can use up the customers' sign-in links.

**SU-9. The API routes.** `POST /public/v1/sign-up/start` takes the dashboard's bearer secret (the one of
the sign-in limiter), the client address and the email. It answers 204 for a known, an unknown and an
invited address alike. `POST /public/v1/sign-up/complete` takes the person's own access token, the one
kind of session that needs no tenant claim. The API verifies the token, then reads the user from
Supabase Auth: the session must be live, the user must be the token's, with a confirmed email, and not
anonymous, banned or deleted. An answer of Supabase Auth that cannot be read is an outage (503), not a
refusal. No other route accepts a session without a tenant claim. A body or token never chooses the
user, the email or the tenant. Neither route is an action: the actor is not a member of any tenant yet,
as with the operator script (IT-9), so there is no approval, receipt or outbox event.

**SU-10. Signed requests.** The two operations use the scheme of `connections.md` C-3 (HMAC over the
environment, host, method, path, time and body, a one minute window, a nonce that works once) with
their own secret, which can be rotated. The nonces share the table `connector_request_nonces`; the
worker removes expired ones as it goes. Logs name the step that failed and an error code, on
the API too when the worker gives no answer. They never hold an address, a name, a token or a key.

**SU-11. The dashboard.** `/sign-up` asks for the email only and answers "check your inbox" for every
address. A limit or an outage is said as such, the same for every address, and no link is sent then. That
holds for Supabase too: once `start` has answered, a refusal to send the email is shown and never hidden
as it is for a sign-in, because every address has a user by then. Only Supabase's wait between two links to
one user reads as sent. A link did go out in the last minute, and saying otherwise after a sign-in for the
same address would tell a stranger that it had an account.

The link opens a session as for a sign-in, and creates nothing. While sign-up is on and the session has no
tenant claim, every page starts the business instead of showing its own content: it asks the dashboard's
server once, by itself, and the server calls `complete`, refreshes the session so that its token carries
the claim, and says whether to go to `/setup`. That is while the tenant has no template applied; otherwise
the page asked for loads. The answer of `complete` alone cannot decide it, because a run whose answer was
lost says `exists` the next time. For `email_in_use` the page says that the address belongs to another
business, and signs out. If `complete` is limited or down, the person stays signed in, every page says that
their business is not ready yet, and one button tries again.

**SU-12. The operator script is unchanged.** `tenant:create` and `db:hosted-tenant-create` behave as
before, and their tenants are never marked free. Neither path takes an address that has a member row or a
tenant claim from the other. An operator's run also goes ahead for an address whose sign-up stopped before
its member row: that person then gets the operator's tenant, and the free one stays behind without members.

## Tests

| ID | Case | Where |
|---|---|---|
| SU-1, SU-11 | Off, limited, down, an email that was not sent; a link that is only opened; a taken address; a try that failed and the next one | `apps/dashboard/test/sign-up.test.ts`, `sign-up-ui.test.ts` |
| SU-1 | Off with nothing set, and on a production deployment; on, every missing or bad value is refused by name, and no message holds a secret | `apps/api/test/sign-up-worker.test.ts` |
| SU-4 | New address, known address, two requests at once, a lost answer | same |
| SU-5 | Every row of the table; another user id for the address | same |
| SU-6 | Name, free mark, profile revision 1, bound owner, claim, in that order; the free mark survives a failure right after the insert | same |
| SU-7 | A failure at every Auth call, then a retry; two completions at once; two users for one address, together and one after the other; a lost or silent lock connection; the worker's own pool at its limit | same |
| SU-3 | Under the runtime role: a signed-up tenant cannot read or change another one, and the role can neither create a tenant, bind an owner nor write the free mark | same |
| SU-10 | Unsigned, wrong secret, wrong path, stale, replayed; the port against the routes | same |
| SU-5, SU-8, SU-9 | Each limit, a `start` that got no answer, the same answer for every address, a token with no claim, a claim that is no tenant ID, a dead session, an answer of Auth that cannot be read | `apps/api/test/sign-up-routes.test.ts` |
| SU-11 | Sign-up through the general setup, in a phone-size browser | with the dashboard |

## Known limits (revision 4)

- A new address takes one Auth call more than a known one, so timing can hint at which addresses have
  a user. Sign-in has the same trait, and both are limited per client address.
- A `complete` that fails still counts. After an outage in which people kept trying, one person (10 tries) or
  everyone new (100 tries) has to wait until the day's window ends. Nothing they did is lost.
- A mail scanner that opens the link uses it up, as for a sign-in, and the person has to ask for another one.
  A scanner that also runs the page's scripts starts the business.
- Users who never follow their link stay in Supabase Auth, without a tenant, until ZSB-31 sweeps them.
- A sign-up that stops after its tenant is inserted, for a user whose email address then changes, cannot be
  finished: the tenant was started for the old address. If that user is deleted, a new one with the address
  gets `email_in_use`. An operator has to help in both cases.
- A Shopify install that stopped before its owner's member row keeps that address from signing up. Opening the
  Shopify app again finishes it. If the app was removed, an operator has to help.
- Someone invited to a workspace cannot start their own with that address until the invitation is
  removed. Someone removed from a workspace keeps its claim, and so needs an operator or another address.
- There is no CAPTCHA. The two limits for everyone together bound the cost of an attack. An attacker who
  fills them stops new sign-ups, and does not stop sign-ins while the email limit of SU-8 is set as it says.
- The native app cannot hold the dashboard's secret, so it needs its own way to call `start`.
