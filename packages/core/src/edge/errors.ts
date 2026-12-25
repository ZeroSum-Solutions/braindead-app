import {
  ActionError, ENRICHMENT_ERROR_CODES, OUTREACH_ERROR_CODES, Refused,
  type ApiErrorBody, type ApiErrorCode, type JsonValue,
} from "@zs/contracts";
import { DatabaseUnavailable } from "@zs/db";
import { StripeRequestFailed } from "../billing/stripe.js";

export type ApiErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 503;
export interface MappedError { readonly status: ApiErrorStatus; readonly body: ApiErrorBody }
/** Fixed core messages only (never token, request, or DB text). */
export class Unauthenticated extends Error {
  constructor(message = "Invalid or missing access token") { super(message); this.name = "Unauthenticated"; }
}
/** 503 (never 401) so callers retry and keep session cookies through an Auth/JWKS outage. */
export class AuthUnavailable extends Error {
  constructor(message = "Supabase Auth did not answer the session check", options?: { cause?: unknown }) {
    super(message, options); this.name = "AuthUnavailable";
  }
}
export class SiteStoreUnavailable extends Error {
  constructor(options?: { cause?: unknown }) { super("The site store did not answer", options); this.name = "SiteStoreUnavailable"; }
}
/** connections.md C-4, C-10: fixed text; `rate_limited` -> 429 (with retryAfterSeconds), `unavailable` -> 503. */
export class ConnectionsRefused extends Error {
  constructor(readonly kind: "rate_limited" | "unavailable", readonly retryAfterSeconds?: number) {
    super(`connections ${kind}`); this.name = "ConnectionsRefused";
  }
}
export const apiErrorBody = (code: ApiErrorCode, message: string, details: Record<string, JsonValue> = {}): ApiErrorBody =>
  ({ error: { code, message, details } });
export const validationError = (message: string, issues: readonly { path: readonly PropertyKey[]; message: string }[]) =>
  new ActionError("ValidationFailed", message, { issues: issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })) });
const CONFLICT_REASONS = new Set([
  "slot_unavailable", "overlap", "stale_revision", "id_in_use", "idempotency_key_reused", "binding_mismatch", "concurrent_update",
  "split_identity", "identity_mismatch", "last_owner", "member_exists", "disclosure_changed", "already_reviewed", "not_draft",
  "no_email", "approved_by_other", "destination_changed", "topup_closed", "wallet_currency", "approval_not_pending",
  "approval_expired", "approval_not_approved", "approval_not_revocable", "stale_source", "endpoint_limit", "token_limit",
  "proposal_limit", "not_dead_letter", "stale_release", "host_in_use", "grant_changed", "invalid_currency", "already_connected",
  "attempt_changed", "account_mismatch", "cancel_in_progress", "cost_cap", "model_error", "model_invalid", "kind_not_available",
  "template_changed", "template_superseded", "template_not_approved", "suggestion_in_progress", "suggestion_used",
  "booking_link_unconfigured", "booking_over", "link_expired", "too_late", "same_time", "not_changeable", "booking_not_started",
  "booking_cancelled", "name_in_use", "stage_limit", "last_stage", "stage_archived", "stage_set_changed", "stage_has_deals",
  "template_already_applied", "setup_facts_differ", "write_tasks_disabled", "disabled", "global_killed", "tenant_killed", "target_disabled", "daily_cap",
  "artifact_cap", "step_open", "variant_expired", "variant_changed", "variant_not_staged", "variant_not_running", "image_not_approved",
  "upload_missing", ...ENRICHMENT_ERROR_CODES, ...OUTREACH_ERROR_CODES, "consent_required", "lease_lost", "intake_not_in_review",
  "intake_changed", "intake_target_changed", "plan_exists", "checkout_open", "checkout_closed", "no_customer", "founding_full",
  "billing_provider", "plan_read_only", "plan_limit", "plan_price_hold", "company_budget",
  "store_not_connected", "store_needs_reconnect", "order_access_denied", "order_reply_address",
  "agents_stopped", "not_stopped", "not_held", "hold_changed", "outcome_unknown", "export_limit", "export_expired",
  "tester_code_invalid", "tester_code_used", "plan_not_free",
]);
const PLAN_LIMIT_RESOURCES = new Set([
  "seats", "bookableResources", "managedConnections", "automationTokens", "sitePublishesPerDay", "modelAgents", "emailsPerMonth",
]);
const REPLY_STATUSES = new Set(["draft", "approved", "sent", "failed", "discarded"]);
const STORED_CURRENCY = /^[A-Z]{3}$/, STRIPE_CHECKOUT_URL = /^https:\/\/[^\s]{1,2040}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isCount = (v: JsonValue | undefined): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isUuid = (v: JsonValue | undefined): v is string => typeof v === "string" && UUID.test(v);
const isDest = (v: JsonValue | undefined) => v === null || (typeof v === "string" && v.length >= 1 && v.length <= 254);
const MESSAGES: Readonly<Record<ApiErrorCode, string>> = {
  ValidationFailed: "Invalid request", Unauthorized: "Invalid or missing access token", Forbidden: "Forbidden",
  NotFound: "Not found", Conflict: "Request conflicts with the current state", RateLimited: "Too many requests",
  Internal: "Internal error", Unavailable: "Service unavailable",
};
const REASON_DETAILS: Readonly<Record<string, (d: Readonly<Record<string, JsonValue>>) => Record<string, JsonValue>>> = {
  not_draft: (d) => typeof d.status === "string" && REPLY_STATUSES.has(d.status) ? { status: d.status } : {},
  approved_by_other: (d) => isUuid(d.approvedBy) ? { approvedBy: d.approvedBy } : {},
  destination_changed: (d) => ({
    ...(isDest(d.destination) ? { destination: d.destination! } : {}),
    ...(isUuid(d.approvalId) ? { approvalId: d.approvalId } : {}), ...(isUuid(d.replyId) ? { replyId: d.replyId } : {}),
  }),
  invalid_currency: (d) => typeof d.currency === "string" && STORED_CURRENCY.test(d.currency) ? { currency: d.currency } : {},
  stage_has_deals: (d) => isCount(d.dealCount) ? { dealCount: d.dealCount } : {},
  checkout_open: (d) => typeof d.checkoutUrl === "string" && STRIPE_CHECKOUT_URL.test(d.checkoutUrl) ? { checkoutUrl: d.checkoutUrl } : {},
  plan_limit: (d) => typeof d.resource === "string" && PLAN_LIMIT_RESOURCES.has(d.resource) && isCount(d.limit) && isCount(d.used)
    ? { resource: d.resource, limit: d.limit, used: d.used } : {},
};
/** Allowlist only documented detail keys; SQL codes and constraint names never leave the server. */
function conflictDetails(d: Readonly<Record<string, JsonValue>>): Record<string, JsonValue> {
  const reason = typeof d.reason === "string" ? (CONFLICT_REASONS.has(d.reason) ? d.reason : "conflict")
    : d.postgresCode === "23P01" ? "overlap" : "concurrent_update";
  return {
    reason, ...(typeof d.currentRevision === "number" ? { currentRevision: d.currentRevision } : {}),
    ...(Object.hasOwn(REASON_DETAILS, reason) ? REASON_DETAILS[reason]!(d) : {}),
  };
}
const mapped = (status: ApiErrorStatus, code: ApiErrorCode, details: Record<string, JsonValue> = {}): MappedError =>
  ({ status, body: apiErrorBody(code, MESSAGES[code], details) });
const TRANSIENT_CONFLICTS: ReadonlySet<string> = new Set(["55P03", "40001", "40P01", "57014"]);
/** Webhook callers retry only 5xx, so transient dispatch conflicts map to DatabaseUnavailable (503). */
export const retryableAsUnavailable = (err: unknown): unknown =>
  err instanceof ActionError && err.code === "Conflict" && TRANSIENT_CONFLICTS.has(String(err.details.postgresCode))
    ? new DatabaseUnavailable("busy", { cause: err }) : err;
const ACTION_CODE_MAP: Readonly<Record<string, (d: Record<string, JsonValue>) => MappedError>> = {
  ValidationFailed: (d) => mapped(400, "ValidationFailed", Array.isArray(d.issues) ? { issues: d.issues } : {}),
  TenantDenied: () => mapped(403, "Forbidden"), NotFound: () => mapped(404, "NotFound"),
  Conflict: (d) => mapped(409, "Conflict", conflictDetails(d)),
  IdempotencyConflict: () => mapped(409, "Conflict", { reason: "idempotency_key_reused" }),
  BindingMismatch: () => mapped(409, "Conflict", { reason: "binding_mismatch" }),
};
export function mapError(err: unknown): MappedError {
  if (err instanceof Unauthenticated) return { status: 401, body: apiErrorBody("Unauthorized", err.message) };
  if (err instanceof DatabaseUnavailable || err instanceof AuthUnavailable || err instanceof SiteStoreUnavailable)
    return mapped(503, "Unavailable");
  if (err instanceof StripeRequestFailed) return err.retry ? mapped(503, "Unavailable") : mapped(500, "Internal");
  if (err instanceof ConnectionsRefused) return err.kind === "rate_limited" ? mapped(429, "RateLimited") : mapped(503, "Unavailable");
  if (err instanceof Refused) return mapped(err.status, "ValidationFailed", { reason: err.reason });
  return err instanceof ActionError ? ACTION_CODE_MAP[err.code]?.(err.details) ?? mapped(500, "Internal") : mapped(500, "Internal");
}
