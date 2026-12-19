import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { idempotencyKeySchema } from "@zs/contracts";
import { signResendWebhook } from "@zs/core";
import {
  call, clock, createApiHarness, NOW, PREVIOUS_RESEND_WEBHOOK_SECRET, RESEND_WEBHOOK_SECRET,
  type ApiHarness, type TenantSetup,
} from "./helpers.js";
import { countActions, expectErr, injectFailTrigger, listSuppressions, readRes, seedDelivery } from "./setup/t11-helpers.js";

const NOW_S = Math.floor(clock.now().getTime() / 1000);
const UNAUTH = { error: { code: "Unauthorized", message: "Invalid webhook signature", details: {} } };
const newId = () => `msg_${randomUUID().replaceAll("-", "")}`;
let h: ApiHarness;
const reports: { id: string; type: string; reason: string | null }[] = [];
beforeAll(async () => {
  h = await createApiHarness({
    resendWebhook: {
      secrets: { current: RESEND_WEBHOOK_SECRET, previous: PREVIOUS_RESEND_WEBHOOK_SECRET },
      report: ({ id, type, outcome }) => { reports.push({ id, type, reason: outcome.handled ? null : outcome.reason }); },
    },
  });
});
afterAll(async () => h.close());

type Delivery = Awaited<ReturnType<typeof seedDelivery>>;
const sent = (t: TenantSetup, opts: { address?: string; provider?: string; providerMessageId?: string | null } = {}) =>
  seedDelivery(h, t, { channel: "email", provider: opts.provider ?? "resend", ...opts });
const emailEvent = (type: string, d: Delivery, data: Record<string, unknown> = {}) => ({
  type, created_at: NOW, data: {
    email_id: d.messageId, from: "Halden & Rowe <bookings@haldenrowe.example>", to: [d.address],
    subject: "Your booking", created_at: NOW, tags: { zs_tenant: d.tenantId, zs_delivery: d.deliveryId }, ...data,
  },
});
const bounce = (d: Delivery, bounceType = "Permanent") =>
  emailEvent("email.bounced", d, { bounce: { type: bounceType, subType: "General", message: "Mailbox does not exist" } });
interface PostOpts {
  id?: string; timestamp?: number; secret?: string; signedBody?: string; headers?: Record<string, string>; unsigned?: boolean;
}
async function post(body: string, opts: PostOpts = {}, app = h.app) {
  const [id, ts] = [opts.id ?? newId(), opts.timestamp ?? NOW_S];
  const sig = opts.unsigned ? {} : {
    "svix-id": id, "svix-timestamp": String(ts),
    "svix-signature": signResendWebhook(opts.secret ?? RESEND_WEBHOOK_SECRET, id, ts, opts.signedBody ?? body),
  };
  const { status, body: parsed } = await readRes(await app.request("/webhooks/resend", {
    method: "POST", headers: { "Content-Type": "application/json", ...sig, ...opts.headers }, body,
  }));
  return { status, body: parsed };
}
const deliver = (ev: unknown, opts: PostOpts = {}) => post(JSON.stringify(ev), opts);
const snapshot = async () => ({
  a: await listSuppressions(h, h.a.tenantId), b: await listSuppressions(h, h.b.tenantId),
  actionsA: await countActions(h, h.a.tenantId), actionsB: await countActions(h, h.b.tenantId),
});
const supRow = (d: Delivery, reason: string, type: string) =>
  ({ channel: "email", address: d.address, reason, source: `resend:${type}:${d.deliveryId}` });
const ignored = (reason: string) => ({ status: 200, body: { handled: false, reason } });

describe("signed bounces and complaints (R-8)", () => {
  it.each([
    ["email.bounced", "bounce", (d: Delivery) => bounce(d)],
    ["email.complained", "complaint", (d: Delivery) => emailEvent("email.complained", d)],
    ["email.suppressed", "bounce", (d: Delivery) => emailEvent("email.suppressed", d)],
  ])("records %s as %s", async (type, reason, make) => {
    const [d, before] = [await sent(h.a), await countActions(h, h.a.tenantId)];
    expect(await deliver(make(d))).toEqual({ status: 200, body: { handled: true } });
    expect((await listSuppressions(h, h.a.tenantId)).filter((r) => r.address === d.address)).toEqual([supRow(d, reason, type)]);
    expect(await countActions(h, h.a.tenantId)).toBe(before + 1);
  });
  it("replays same svix-id once and accepts uncertain delivery with name/value tags", async () => {
    const [d, id, before] = [await sent(h.b), newId(), await countActions(h, h.b.tenantId)];
    for (const opts of [{ id }, { id }, { id, timestamp: NOW_S + 60 }])
      expect(await deliver(bounce(d), opts)).toEqual({ status: 200, body: { handled: true } });
    expect((await listSuppressions(h, h.b.tenantId)).filter((r) => r.address === d.address)).toHaveLength(1);
    expect(await countActions(h, h.b.tenantId)).toBe(before + 1);
    const u = await sent(h.a, { providerMessageId: null });
    const ev = bounce(u);
    ev.data.tags = [{ name: "zs_tenant", value: u.tenantId }, { name: "zs_delivery", value: u.deliveryId }] as never;
    expect(await deliver(ev)).toEqual({ status: 200, body: { handled: true } });
    expect((await listSuppressions(h, h.a.tenantId)).map((r) => r.address)).toContain(u.address);
  });
  it.each([
    ["transient bounce", (d: Delivery) => bounce(d, "Transient"), "bounce_not_permanent"],
    ["undetermined bounce", (d: Delivery) => bounce(d, "Undetermined"), "bounce_not_permanent"],
    ["delivered", (d: Delivery) => emailEvent("email.delivered", d), "no_suppression"],
    ["opened", (d: Delivery) => emailEvent("email.opened", d), "no_suppression"],
  ])("acknowledges %s without writing", async (_label, make, reason) => {
    const [d, before] = [await sent(h.a), await snapshot()];
    expect(await deliver(make(d))).toEqual(ignored(reason));
    expect(await snapshot()).toEqual(before);
  });
});

describe("signature and body checks (R-7)", () => {
  const otherSecret = "whsec_" + Buffer.from(["other", "resend", "z".repeat(32)].join("-")).toString("base64");
  it.each<[string, (body: string, addr: string) => PostOpts]>([
    ["unsigned", () => ({ unsigned: true })], ["wrong secret", () => ({ secret: otherSecret })],
    ["tampered body", (b, a) => ({ signedBody: b.replace(a, "someone-else@haldenrowe.example") })],
    ["six minutes early", () => ({ timestamp: NOW_S - 360 })], ["six minutes late", () => ({ timestamp: NOW_S + 360 })],
    ["no v1 entry", () => ({ headers: { "svix-signature": "v2,AAAA" } })],
    ["bad timestamp", () => ({ headers: { "svix-timestamp": "soon" } })],
  ])("answers 401 for %s and writes nothing", async (_name, makeOpts) => {
    const [d, before] = [await sent(h.a), await snapshot()];
    const body = JSON.stringify(bounce(d));
    expect(await post(body, makeOpts(body, d.address!))).toEqual({ status: 401, body: UNAUTH });
    expect(await snapshot()).toEqual(before);
  });
  it("accepts previous secret during rotation and webhook-* headers", async () => {
    const d1 = await sent(h.a);
    expect(await deliver(bounce(d1), { secret: PREVIOUS_RESEND_WEBHOOK_SECRET })).toEqual({ status: 200, body: { handled: true } });
    const [d2, id] = [await sent(h.a), newId()];
    const body = JSON.stringify(bounce(d2));
    const headers = {
      "webhook-id": id, "webhook-timestamp": String(NOW_S),
      "webhook-signature": signResendWebhook(RESEND_WEBHOOK_SECRET, id, NOW_S, body),
    };
    expect(await post(body, { unsigned: true, headers })).toEqual({ status: 200, body: { handled: true } });
    expect((await listSuppressions(h, h.a.tenantId)).map((r) => r.address)).toEqual(expect.arrayContaining([d1.address, d2.address]));
  });
  it("answers 400 non-JSON, 413 >256 KiB, ignores unread shapes, handles null fields", async () => {
    const [d, before] = [await sent(h.a), await snapshot()];
    expectErr(await post("{not json"), 400, "ValidationFailed");
    expectErr(await deliver({ ...bounce(d), padding: "x".repeat(256 * 1024) }), 413, "ValidationFailed");
    for (const ev of [{ type: "contact.created", data: { id: randomUUID() } }, [], "text", { type: "email.delivered" }])
      expect(await deliver(ev)).toEqual(ignored("unread_event"));
    expect(await snapshot()).toEqual(before);
    const [d1, d2, d3] = [await sent(h.a), await sent(h.a), await sent(h.a)];
    expect(await deliver(emailEvent("email.bounced", d1, { bounce: null }))).toEqual({ status: 200, body: { handled: true } });
    expect((await listSuppressions(h, h.a.tenantId)).map((r) => r.address)).toContain(d1.address);
    expect(await deliver(emailEvent("email.bounced", d2, { bounce: { type: null } }))).toEqual({ status: 200, body: { handled: true } });
    expect(await deliver(emailEvent("email.complained", d3, { tags: null }))).toEqual(ignored("untagged"));
  });
  it.each(["email.bounced", "email.complained", "email.suppressed"])(
    "answers 400 and reports unreadable %s so Resend retries", async (type) => {
      const [d, before] = [await sent(h.a), await snapshot()];
      for (const ev of [{ type }, emailEvent(type, d, { to: 42 }), emailEvent(type, d, { bounce: "Permanent" })]) {
        const id = newId();
        expect(expectErr(await deliver(ev, { id }), 400, "ValidationFailed").message).toBe("Unreadable suppression event");
        expect(reports.at(-1)).toEqual({ id, type, reason: "malformed_event" });
      }
      expect(await snapshot()).toEqual(before);
    });
});

describe("tag scoping, two-tenant denial, DB retries, and off mode (R-8)", () => {
  it("ignores mismatched deliveries, isolates two tenants, and reserves email-feedback:", async () => {
    const [d, fake, before] = [await sent(h.a), await sent(h.a, { provider: "fake" }), await snapshot()];
    for (const [name, ev, reason] of [
      ["untagged", emailEvent("email.bounced", d, { tags: undefined }), "untagged"],
      ["tags not ids", emailEvent("email.bounced", d, { tags: { zs_tenant: "acme", zs_delivery: "1" } }), "untagged"],
      ["unknown delivery", bounce({ ...d, deliveryId: randomUUID() }), "unknown_delivery"],
      ["unknown tenant", bounce({ ...d, tenantId: randomUUID() }), "unknown_delivery"],
      ["fake provider", bounce(fake), "unknown_delivery"],
      ["email_id mismatch", emailEvent("email.bounced", d, { email_id: randomUUID() }), "email_mismatch"],
      ["recipient mismatch", emailEvent("email.bounced", d, { to: ["someone-else@haldenrowe.example"] }), "recipient_mismatch"],
    ] as [string, unknown, string][]) expect(await deliver(ev), name).toEqual(ignored(reason));
    expect(await snapshot()).toEqual(before);

    const address = `shared-${randomUUID().slice(0, 8)}@haldenrowe.example`;
    const [dA, dB, snap2] = [await sent(h.a, { address }), await sent(h.b, { address }), await snapshot()];
    for (const ev of [bounce({ ...dB, tenantId: h.a.tenantId }), bounce({ ...dA, tenantId: h.b.tenantId })])
      expect(await deliver(ev)).toEqual(ignored("unknown_delivery"));
    expect(await snapshot()).toEqual(snap2);
    expect(await deliver(bounce(dB))).toEqual({ status: 200, body: { handled: true } });
    expect((await listSuppressions(h, h.b.tenantId)).filter((r) => r.address === address)).toEqual([supRow(dB, "bounce", "email.bounced")]);
    expect((await listSuppressions(h, h.a.tenantId)).map((r) => r.address)).not.toContain(address);
    expect(await countActions(h, h.a.tenantId)).toBe(snap2.actionsA);

    expect(idempotencyKeySchema.safeParse("email-feedback:msg_1").success).toBe(false);
    expect((await call(h.app, "POST", "/v1/crm/contacts", {
      token: h.a.token, key: `email-feedback:${newId()}`, body: { displayName: "Ada", email: "ada@haldenrowe.example" },
    })).status).toBe(400);
  });
  it.each(["55P03", "40001", "40P01", "57014"])("hits %s -> 503, retry suppresses once", async (sqlstate) => {
    const [d, id] = [await sent(h.a), newId()];
    const restore = await injectFailTrigger(h.database.pool, "suppressions", "address", d.address!, sqlstate);
    const first = await deliver(bounce(d), { id });
    await restore();
    expectErr(first, 503, "Unavailable");
    const mine = async () => (await listSuppressions(h, d.tenantId)).filter((r) => r.address === d.address);
    expect(await mine()).toEqual([]);
    expect(await deliver(bounce(d), { id })).toEqual({ status: 200, body: { handled: true } });
    expect(await mine()).toEqual([supRow(d, "bounce", "email.bounced")]);
  });
  it("serves 404 without a webhook secret", async () => {
    const off = await createApiHarness();
    try { expectErr(await post(JSON.stringify({ type: "email.bounced", data: {} }), {}, off.app), 404, "NotFound"); }
    finally { await off.close(); }
  });
});
