import { apiErrorBodySchema, type ApiErrorBody, type ApiErrorCode } from "@zs/contracts";

export type ApiErrorKind =
  | "validation" | "unauthorized" | "forbidden" | "not_found"
  | "conflict" | "rate_limited" | "server" | "network" | "invalid_response";

const issueMsg = (i: { message?: unknown } | null) => (typeof i?.message === "string" ? [i.message] : []);
/** The one error type every API implementation (HTTP or demo) throws. `message` is safe to show. */
export class ApiError extends Error {
  constructor(
    readonly kind: ApiErrorKind, message: string, readonly status: number | null = null,
    readonly code: string | null = null, readonly details: Readonly<Record<string, unknown>> = {},
  ) { super(message); this.name = "ApiError"; }
  get reason() { return typeof this.details.reason === "string" ? this.details.reason : null; }
  get issueMessages() { return Array.isArray(this.details.issues) ? this.details.issues.flatMap(issueMsg) : []; }
  get field() {
    if (!Array.isArray(this.details.issues)) return null;
    for (const i of this.details.issues) {
      const path = (i as { path?: unknown } | null)?.path;
      if (typeof path === "string" && path) return path.split(".")[0]!;
    }
    return null;
  }
}

const STATUS_KINDS: Record<number, ApiErrorKind> = {
  400: "validation", 413: "validation", 422: "validation", 401: "unauthorized",
  403: "forbidden", 404: "not_found", 409: "conflict", 429: "rate_limited",
};
export const kindForStatus = (status: number): ApiErrorKind => STATUS_KINDS[status] ?? "server";
const DEFAULT_MESSAGES: Record<ApiErrorKind, string> = {
  validation: "Some details need another look.",
  unauthorized: "Your session ended. Sign in again.",
  forbidden: "You do not have access to this.",
  not_found: "We could not find that.",
  conflict: "Something changed while you were working.",
  rate_limited: "Too many requests. Wait a minute, then try again.",
  server: "Something went wrong on our side. Try again.",
  network: "You look offline. Check your connection and try again.",
  invalid_response: "We got an answer we did not expect. Try again.",
};
export const defaultMessage = (kind: ApiErrorKind): string => DEFAULT_MESSAGES[kind];

const ISSUE_MESSAGES: Record<string, string> = { "At least one identity is required": "Add an email or a phone number." };
const VALIDATION_REASON_MESSAGES: Record<string, string> = {
  invalid_time_zone: "We do not know that time zone. Choose one from the list.",
};
const FIELD_MESSAGES: Record<string, string> = {
  contentType: "Upload a PNG, JPEG or WebP photo.", byteLength: "That photo is too large. Upload one under 10 MB.",
  email: "Enter an email address like name@example.com.", phone: "Enter a phone number with country code, like +1 212 555 0142.",
  displayName: "Names can be up to 200 characters.",
};
export const READ_ONLY_MESSAGE = "Your business is read-only until billing is fixed. Open Account, then Plan.";
const CONFLICT_MESSAGES: Record<string, string> = {
  overlap: "That time was just taken.",
  slot_unavailable: "That time was just taken.",
  stale_revision: "This deal changed since you loaded it.",
  split_identity: "That email and phone belong to two different customers.",
  identity_mismatch: "That email or phone is already on another customer record.",
  name_in_use: "Another stage already has that name.",
  stage_limit: "This pipeline has reached its limit of 30 stages (200 with archived ones).",
  last_stage: "A pipeline needs at least one stage.",
  stage_archived: "That stage is archived. Restore it first.",
  stage_set_changed: "The stages changed while you were editing. They are reloaded; try again.",
  stage_has_deals: "Deals are still in this stage. Choose where they go.",
  idempotency_key_reused: "This request was already used for a different change.",
  concurrent_update: "Someone saved a change at the same moment. Try again.",
  already_reviewed: "This website request was already reviewed.",
  last_owner: "A business needs at least one owner. Make someone else an owner first.",
  member_exists: "That email is already on the team.",
  not_draft: "This reply is no longer a draft. Someone approved or discarded it first.",
  no_email: "This customer has no email address yet. Add one in Customers, then approve the reply.",
  destination_changed:
    "The customer's address changed since you opened this reply. Nothing was sent. Check the new address, then approve again.",
  order_reply_address:
    "This reply can go only to the address the order was placed from. The customer has a different address now. For a new reply, the order must be looked up again.",
  store_not_connected: "No store is connected, so we cannot look up orders.",
  store_needs_reconnect: "Your store needs to be connected again before we can look up orders.",
  order_access_denied: "Your store does not let us check who placed an order.",
  approved_by_other: "Another owner already approved this reply. They finish sending it, or revoke their approval first.",
  agents_stopped: "Your agents are stopped, so nothing was sent. Try again after an owner resumes them.",
  stale_release: "Another version went live since you opened this page.",
  intake_not_in_review: "This price list is no longer waiting for review.",
  intake_changed: "The proposed changes were updated. Review them again.",
  intake_target_changed: "An item changed since you reviewed this list. Nothing was applied. Open the list and review it again.",
  enrichment_unavailable: "Company details are not switched on for this business yet.",
  enrichment_no_company_domain: "This customer has no company email address, so there is no company to look up.",
  enrichment_blocked: "Company details are turned off for this customer.",
  enrichment_region_blocked: "We do not look up company details for customers in the EU or UK.",
  enrichment_region_unknown: "We cannot tell where this customer is. An owner can confirm they are outside the EU and UK first.",
  insufficient_funds: "Your balance is too low for a lookup. Add funds, then try again.",
  enrichment_daily_cap: "You reached today's limit on lookups. Try again tomorrow.",
  enrichment_result_expired: "Those details expired. Ask for them again.",
  variant_changed: "This image changed since you looked at it. Look at it again before you decide.",
  variant_not_staged: "This image is no longer waiting for a decision. Someone may have decided already.",
  variant_expired: "This image waited too long and was removed. Make it again if you still want it.",
  approval_not_pending: "Someone already decided this. The list now shows what is left.",
  approval_expired: "This expired before anyone decided it. If you still need it, ask for it again.",
  template_already_applied: "This business already has a setup. It cannot be changed here.",
  setup_facts_differ: "This business is already set up with other details. You can change them in Settings.",
  plan_price_hold: "Your plan is being checked with our billing provider. Try again later or contact support.",
  plan_read_only: READ_ONLY_MESSAGE,
  plan_limit: "Your plan's limit is reached. Choose a bigger plan in Account, then Plan.",
  no_customer: "There is no billing account yet. Choose a plan first.",
  checkout_open: "A checkout is already open. Finish it, or wait an hour and start again.",
  checkout_closed: "That checkout closed. Start a new one.",
  tester_code_invalid: "This code does not work for your account. Check it, and that you signed up with the address it was sent to.",
  tester_code_used: "Your business already used a tester code.",
  plan_not_free: "A tester code is for a business with no plan.",
  plan_exists: "You already have a plan. Change it in Manage billing.",
  cost_cap: "This agent's daily limit for the writing service is used up or set to zero.",
  company_budget: "Your agents and website tasks together reached the company's daily limit. Try again later.",
  billing_provider: "Your plan is billed through Shopify. Manage it from your Shopify admin.",
  export_limit: "Your business started 5 exports in the last 24 hours. Try again tomorrow.",
  export_expired: "This export took longer than an hour, so it stopped. Start a new one.",
};

const SLOT_TAKEN = new Set(["overlap", "slot_unavailable"]);
const DEAL_CHANGED = new Set(["stale_revision", "concurrent_update"]);
const REPLY_CONFLICT = new Set(["not_draft", "no_email", "approved_by_other", "destination_changed", "order_reply_address"]);
export const CALENDAR_UNAVAILABLE = "This calendar is not available to your account.";

export const isApiError = (error: unknown, kind?: ApiErrorKind): error is ApiError =>
  error instanceof ApiError && (kind === undefined || error.kind === kind);
const isConflict = (error: unknown, r: string | ReadonlySet<string>): error is ApiError =>
  isApiError(error, "conflict") && error.reason !== null && (typeof r === "string" ? error.reason === r : r.has(error.reason));
export const isSlotTaken = (e: unknown) => isConflict(e, SLOT_TAKEN);
export const isStaleRevision = (e: unknown) => isConflict(e, "stale_revision");
export const isDealChanged = (e: unknown) => isConflict(e, DEAL_CHANGED);
export const isStaleRelease = (e: unknown) => isConflict(e, "stale_release");
export const isReplyConflict = (e: unknown) => isConflict(e, REPLY_CONFLICT);
export const isSettingsChanged = isDealChanged;

/** Turn a non-2xx response body into an ApiError; shown copy comes from status, reason, and field only. */
export function errorFromBody(status: number, body: unknown): ApiError {
  const kind = kindForStatus(status);
  const parsed = apiErrorBodySchema.safeParse(body);
  const error: ApiErrorBody["error"] | null = parsed.success ? parsed.data.error : null;
  const r = new ApiError(kind, defaultMessage(kind), status, error?.code ?? null, error?.details ?? {});
  const f = kind === "validation"
    ? VALIDATION_REASON_MESSAGES[r.reason ?? ""] ?? FIELD_MESSAGES[r.field ?? ""]
      ?? r.issueMessages.map((m) => ISSUE_MESSAGES[m]).find(Boolean)
    : kind === "conflict" ? CONFLICT_MESSAGES[r.reason ?? ""] : undefined;
  return f ? new ApiError(kind, f, status, r.code, r.details) : r;
}

/** Kept in parity with packages/core/src/edge/errors.ts (checked by test/error-parity.test.ts). */
export const API_ERRORS: Readonly<Record<ApiErrorCode, { status: number; message: string }>> = {
  ValidationFailed: { status: 400, message: "Invalid request" }, Unauthorized: { status: 401, message: "Invalid or missing access token" },
  Forbidden: { status: 403, message: "Forbidden" }, NotFound: { status: 404, message: "Not found" },
  Conflict: { status: 409, message: "Request conflicts with the current state" },
  RateLimited: { status: 429, message: "Too many requests" },
  Internal: { status: 500, message: "Internal error" }, Unavailable: { status: 503, message: "Service unavailable" },
};
export const demoErrorBody = (code: ApiErrorCode, details: Record<string, unknown> = {}): ApiErrorBody => ({
  error: { code, message: API_ERRORS[code].message, details: details as ApiErrorBody["error"]["details"] },
});
export const demoError = (code: ApiErrorCode, details: Record<string, unknown> = {}): ApiError =>
  errorFromBody(API_ERRORS[code].status, demoErrorBody(code, details));
export const demoValidationError = (issues: readonly { path: readonly PropertyKey[]; message: string }[]): ApiError =>
  demoError("ValidationFailed", { issues: issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })) });

const notFound = (message: string) => () => new ApiError("not_found", message, 404, "NotFound");
export const threadNotFound = notFound("We could not find that conversation. It may have moved to the customer's thread.");
export const contactNotFound = notFound("We could not find that customer.");
export const proposalNotFound = notFound("We could not find that suggested detail. It may have been decided already.");
export const runNotFound = notFound("We could not find that run.");
