// docs/requirements/inbound-email.md tests 3, 4, 5 and 10 at the HTTP edge (IE-3, IE-4, IE-8).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Conflict, INBOUND_EMAIL_RECEIVED_EVENT } from "@zs/contracts";
import { DatabaseUnavailable, signResendWebhook } from "@zs/core";
import type { ScopedDatabase } from "@zs/db";
import {
  appOnDatabase, clock, createApiHarness, INBOUND_EMAIL_DOMAIN, PREVIOUS_RESEND_INBOUND_WEBHOOK_SECRET,
  RESEND_INBOUND_WEBHOOK_SECRET, RESEND_WEBHOOK_SECRET, type ApiHarness, type TenantSetup,
} from "./helpers.js";
import type { ResendInboundWebhookConfig } from "../src/app.js";
const PATH = "/webhooks/resend/inbound", NOW_S = Math.floor(clock.now().getTime() / 1000), DOM = INBOUND_EMAIL_DOMAIN;
const UNAUTH = { error: { code: "Unauthorized", message: "Invalid webhook signature", details: {} } };
const SENDER = "Pat Guest <pat.guest@example.org>", SUBJECT = "Question about my booking";
type Report = Parameters<NonNullable<ResendInboundWebhookConfig["report"]>>[0];
let h: ApiHarness;
const reports: Report[] = [], report = (e: Report) => { reports.push(e); };
beforeAll(async () => {
  h = await createApiHarness({
    resendInboundWebhook: { secrets: { current: RESEND_INBOUND_WEBHOOK_SECRET, previous: PREVIOUS_RESEND_INBOUND_WEBHOOK_SECRET }, report },
  });
});
afterAll(async () => h.close());
const newId = () => `msg_${randomUUID().replaceAll("-", "")}`;
const handleOf = (t: TenantSetup) => h.fixture.service(async (tx) => (await tx.query<{ handle: string }>(
  "SELECT handle FROM inbound_email_addresses WHERE tenant_id=$1 AND status='active' AND kind='reply'", [t.tenantId])).rows[0]!.handle);
const received = (data: Record<string, unknown>) => ({
  type: "email.received", created_at: clock.now().toISOString(),
  data: { email_id: randomUUID(), from: SENDER, to: [], subject: SUBJECT, created_at: clock.now().toISOString(), ...data },
});
interface Post {
  id?: string; timestamp?: number; secret?: string; signedBody?: string;
  headers?: Record<string, string>; unsigned?: boolean; webhookHeaders?: boolean;
}
async function post(body: string, opts: Post = {}, app = h.app) {
  const id = opts.id ?? newId(), ts = opts.timestamp ?? NOW_S, p = opts.webhookHeaders ? "webhook" : "svix";
  const sig = signResendWebhook(opts.secret ?? RESEND_INBOUND_WEBHOOK_SECRET, id, ts, opts.signedBody ?? body);
  const hdrs: Record<string, string> = opts.unsigned ? {} : { [`${p}-id`]: id, [`${p}-timestamp`]: String(ts), [`${p}-signature`]: sig };
  const r = await app.request(PATH, { method: "POST", headers: { "Content-Type": "application/json", ...hdrs, ...opts.headers }, body });
  const text = await r.text(); let parsed: unknown = text;
  try { parsed = text ? JSON.parse(text) as unknown : null; } catch { /* plain-text 404 */ }
  return { status: r.status, body: parsed };
}
const deliver = (ev: unknown, opts: Post = {}, app = h.app) => post(JSON.stringify(ev), opts, app);
const rows = (tId: string) => h.fixture.service(async (tx) => (await tx.query<{
  provider_email_id: string; from_address: string; subject: string | null; reply_ref: string | null; status: string;
}>("SELECT provider_email_id, from_address, subject, reply_ref, status FROM inbound_emails WHERE tenant_id=$1 ORDER BY provider_email_id",
  [tId])).rows);
const events = (tId: string) => h.fixture.service(async (tx) => Number((await tx.query<{ n: string }>(
  "SELECT count(*) AS n FROM outbox WHERE tenant_id=$1 AND event_type=$2", [tId, INBOUND_EMAIL_RECEIVED_EVENT])).rows[0]!.n));
const snap = async () => ({
  a: await rows(h.a.tenantId), b: await rows(h.b.tenantId), ea: await events(h.a.tenantId), eb: await events(h.b.tenantId),
});
const faultyApp = (db: ScopedDatabase) => appOnDatabase(db, {
  resendInboundWebhook: { secrets: { current: RESEND_INBOUND_WEBHOOK_SECRET }, domain: DOM, report },
});

describe("signature, body, routing, retries, faults and dark route (tests 3, 4, 5, 10, IE-3, IE-4, IE-8)", () => {
  it("checks signatures/rotation/headers, >256 KiB cap, non-JSON, unread events and malformed email.received", async () => {
    const handle = await handleOf(h.a), to = [`${handle}@${DOM}`], ev = received({ to }), body = JSON.stringify(ev);
    const forged = "whsec_" + Buffer.from(["forged", "inbound", "z".repeat(32)].join("-")).toString("base64"), before = await snap();
    for (const [name, opts] of [
      ["missing", { unsigned: true }], ["forged", { secret: forged }], ["bounce secret", { secret: RESEND_WEBHOOK_SECRET }],
      ["tampered", { signedBody: body.replace(SUBJECT, "Other") }], ["stale", { timestamp: NOW_S - 360 }],
      ["future", { timestamp: NOW_S + 360 }],
    ] as [string, Post][]) expect(await post(body, opts), name).toEqual({ status: 401, body: UNAUTH });
    expect([await snap(), await deliver(received({ to }), { secret: PREVIOUS_RESEND_INBOUND_WEBHOOK_SECRET }),
      await deliver(received({ to }), { webhookHeaders: true }), (await rows(h.a.tenantId)).length])
      .toEqual([before, { status: 200, body: { handled: true } }, { status: 200, body: { handled: true } }, before.a.length + 2]);
    const b2 = await snap(), big = { ...received({ to }), padding: "x".repeat(256 * 1024) }, badId = newId();
    expect(await deliver(big)).toMatchObject({ status: 413, body: { error: { code: "ValidationFailed" } } });
    expect((await deliver(big, { headers: { "Content-Length": "100" } })).status).toBe(413);
    expect(await post("not json {"))
      .toMatchObject({ status: 400, body: { error: { code: "ValidationFailed", message: "Invalid webhook payload" } } });
    expect((await deliver(received({ from: "\u0000", to: ["someone@elsewhere.test"] }), { id: badId })).status).toBe(200);
    expect(reports.at(-1)).toMatchObject({ id: badId, outcome: { handled: false, reason: "unrouted" } });
    for (const type of ["email.bounced", "email.delivered", "contact.created"])
      expect(await deliver({ type, data: {} }), type).toEqual({ status: 200, body: { handled: false, reason: "unread_event" } });
    for (const [i, u] of [
      { type: "email.received", data: { from: SENDER, to } }, { type: "email.received", data: { email_id: "has space", from: SENDER, to } },
      { type: "email.received", data: { email_id: randomUUID(), to } },
      { type: "email.received", data: { email_id: randomUUID(), from: SENDER, to: "not a list" } },
      { type: "email.received" }, { type: "email.received", data: { email_id: randomUUID(), from: SENDER } },
      received({ email_id: "x".repeat(187), to }), received({ from: "\u0000\u0007 ", to }),
    ].entries()) {
      const id = newId(), r = await deliver(u, { id });
      expect(r, String(i))
        .toMatchObject({ status: 400, body: { error: { code: "ValidationFailed", message: "Unreadable email.received event" } } });
      expect(reports.at(-1)).toMatchObject({ id, outcome: { handled: false, reason: "malformed_event" } });
    }
    expect(await snap()).toEqual(b2);
  });
  it("routes to/cc/bcc, sanitizes/drops body, splits multi-tenant To, hides unrouted PII, dedups retries, and maps faults", async () => {
    const a = await handleOf(h.a), b = await handleOf(h.b);
    for (const field of ["to", "cc", "bcc"]) {
      const ev = received({ [field]: ["someone@example.org", `Halden <${a}@${DOM}>`] });
      expect([await deliver(ev), (await rows(h.a.tenantId)).map((r) => r.provider_email_id).includes(ev.data.email_id)], field)
        .toEqual([{ status: 200, body: { handled: true } }, true]);
    }
    const clean = received({ to: [`${b}@${DOM}`], subject: "Line one\r\nline two", text: "Body text", html: "<p>Body</p>" });
    expect(await deliver(clean)).toEqual({ status: 200, body: { handled: true } });
    const bodyText = await h.fixture.service(async (tx) => (await tx.query<{ body_text: string | null }>(
      "SELECT body_text FROM inbound_emails WHERE tenant_id=$1 AND provider_email_id=$2", [h.b.tenantId, clean.data.email_id])).rows[0]!);
    expect([(await rows(h.b.tenantId)).find((r) => r.provider_email_id === clean.data.email_id), bodyText.body_text]).toEqual([{
      provider_email_id: clean.data.email_id, from_address: "pat.guest@example.org", subject: "Line one line two",
      reply_ref: null, status: "received",
    }, null]);
    const ctrl = received({
      email_id: "y".repeat(186), to: [`${b}@${DOM}`], from: "odd\u0085\u009bname\u202e", subject: "Pay \u202etxt.exe\u2069",
    });
    const huge = received({
      to: [`${b}@${DOM}`, ...Array.from({ length: 50 }, (_, i) => `x${i}@elsewhere.test`), "y".repeat(5000)],
      received_for: ["z".repeat(5000)], subject: "s".repeat(120_000),
    });
    expect([await deliver(ctrl), await deliver(huge)])
      .toEqual([{ status: 200, body: { handled: true } }, { status: 200, body: { handled: true } }]);
    const bRows = await rows(h.b.tenantId);
    expect([bRows.find((r) => r.provider_email_id === ctrl.data.email_id),
      bRows.find((r) => r.provider_email_id === huge.data.email_id)?.subject])
      .toEqual([expect.objectContaining({ from_address: "oddname", subject: "Pay txt.exe" }), "s".repeat(200)]);
    const dual = received({ to: [`${a}@${DOM}`, `${b}@${DOM}`] });
    expect(await deliver(dual)).toEqual({ status: 200, body: { handled: true } });
    const out = reports.at(-1)!.outcome;
    expect([(await rows(h.a.tenantId)).filter((r) => r.provider_email_id === dual.data.email_id).length,
      (await rows(h.b.tenantId)).filter((r) => r.provider_email_id === dual.data.email_id).length,
      out.handled && out.tenants.map((t) => t.tenantId).sort()]).toEqual([1, 1, [h.a.tenantId, h.b.tenantId].sort()]);
    const disabled = "disabledhandle22";
    await h.fixture.service((tx) => tx.query("INSERT INTO inbound_email_addresses (tenant_id,id,handle,kind,status,disabled_at,created_at) "
      + "VALUES ($1,$2,$3,'reply','disabled',$4,$4)", [h.a.tenantId, randomUUID(), disabled, clock.now()]));
    const before = await snap();
    for (const [name, data] of [
      ["unknown", { to: [`aaaaaaaaaaaaaaaa@${DOM}`] }], ["disabled", { to: [`${disabled}@${DOM}`] }],
      ["malformed", { to: [`${a}-x@${DOM}`] }], ["other domain", { to: [`${a}@other.example`] }],
      ["received_for only", { to: ["someone@example.org"], received_for: [`${a}@${DOM}`] }],
    ] as [string, Record<string, unknown>][]) {
      const start = reports.length;
      expect(await deliver(received(data)), name).toEqual({ status: 200, body: { handled: false, reason: "unrouted" } });
      const text = JSON.stringify(reports.slice(start)); expect(reports.slice(start), name).toHaveLength(1);
      for (const s of [a, disabled, "pat.guest", "example.org", SUBJECT, DOM]) expect(text, `${name}: ${s}`).not.toContain(s);
    }
    expect([reports.at(-1)!.outcome, await snap()]).toEqual([{ handled: false, reason: "unrouted", receivedForUnrouted: 1 }, before]);
    const retryEv = received({ to: [`${a}@${DOM}`] }), rid = newId(), evBefore = await events(h.a.tenantId);
    for (const opts of [{ id: rid }, { id: rid, timestamp: NOW_S + 60 }, {}])
      expect(await deliver(retryEv, opts)).toEqual({ status: 200, body: { handled: true } });
    expect([(await rows(h.a.tenantId)).filter((r) => r.provider_email_id === retryEv.data.email_id).length,
      await events(h.a.tenantId), (await deliver(received({ to: [`${a}@${DOM}`] }), {}, appOnDatabase(h.database.db))).status])
      .toEqual([1, evBefore + 1, 404]);
    const dbErr = () => Promise.reject(new DatabaseUnavailable("connect")), bug = () => Promise.reject(new Error("bug"));
      const lockErr = () => Promise.reject(Object.assign(new Error("lock timeout"), { code: "55P03" }));
      for (const [overrides, status, code, reason] of [
        [{ tenant: dbErr, withoutTenant: dbErr }, 503, "Unavailable", "unavailable"],
        [{ tenant: bug, withoutTenant: bug }, 500, "Internal", "failed"],
        [{ withoutTenant: lockErr }, 503, "Unavailable", "unavailable"],
        [{ tenant: () => Promise.reject(new Conflict("refused")) }, 500, "Internal", "failed"],
      ] as const) {
      const id = newId(), r = await deliver(received({ to: [`${a}@${DOM}`] }), { id }, faultyApp({ ...h.database.db, ...overrides }));
      expect([r.status, (r.body as { error: { code: string } }).error.code]).toEqual([status, code]);
      expect(reports.at(-1)).toMatchObject({ id, outcome: { handled: false, reason } });
    }
  });
});
