import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { idempotencyKeySchema } from "@zs/contracts";
import { signResendWebhook } from "@zs/core";
import { PREVIOUS_RESEND_WEBHOOK_SECRET, RESEND_WEBHOOK_SECRET } from "./helpers.js";
import {
  call, clock, countActions, expectErr, injectFailTrigger, listSuppressions, NOW, readRes,
  seedDelivery, supOf, UNAUTH_WEBHOOK, useHarness, withHarness, type TenantSetup,
} from "./setup/t11-helpers.js";

const [NOW_S, OK] = [Math.floor(clock.now().getTime() / 1000), { status: 200, body: { handled: true } }];
const newId = () => `msg_${randomUUID().replaceAll("-", "")}`;
const reports: { id: string; type: string; reason: string | null }[] = [];
const getH = useHarness({
  resendWebhook: {
    secrets: { current: RESEND_WEBHOOK_SECRET, previous: PREVIOUS_RESEND_WEBHOOK_SECRET },
    report: ({ id, type, outcome }) => { reports.push({ id, type, reason: outcome.handled ? null : outcome.reason }); },
  },
});

type Delivery = Awaited<ReturnType<typeof seedDelivery>>;
const sent = (t: TenantSetup, opts: { address?: string; provider?: string; providerMessageId?: string | null } = {}) =>
  seedDelivery(getH(), t, { channel: "email", provider: opts.provider ?? "resend", ...opts });
const emailEvent = (type: string, d: Delivery, data: Record<string, unknown> = {}) => ({
  type, created_at: NOW, data: { email_id: d.messageId, from: "Halden & Rowe <bookings@haldenrowe.example>", to: [d.address],
    subject: "Your booking", created_at: NOW, tags: { zs_tenant: d.tenantId, zs_delivery: d.deliveryId }, ...data },
});
const bounce = (d: Delivery, bounceType = "Permanent") =>
  emailEvent("email.bounced", d, { bounce: { type: bounceType, subType: "General", message: "Mailbox does not exist" } });
interface PostOpts {
  id?: string; timestamp?: number; secret?: string; signedBody?: string; headers?: Record<string, string>; unsigned?: boolean;
}
async function post(body: string, opts: PostOpts = {}, app = getH().app) {
  const [id, ts] = [opts.id ?? newId(), opts.timestamp ?? NOW_S];
  const sig = opts.unsigned ? {} : { "svix-id": id, "svix-timestamp": String(ts),
    "svix-signature": signResendWebhook(opts.secret ?? RESEND_WEBHOOK_SECRET, id, ts, opts.signedBody ?? body) };
  const { status, body: parsed } = await readRes(await app.request("/webhooks/resend", {
    method: "POST", headers: { "Content-Type": "application/json", ...sig, ...opts.headers }, body }));
  return { status, body: parsed };
}
const deliver = (ev: unknown, opts: PostOpts = {}) => post(JSON.stringify(ev), opts);
const snapshot = async () => {
  const h = getH();
  return { a: await listSuppressions(h, h.a.tenantId), b: await listSuppressions(h, h.b.tenantId),
    actionsA: await countActions(h, h.a.tenantId), actionsB: await countActions(h, h.b.tenantId) };
};
const supRow = (d: Delivery, reason: string, type: string) =>
  ({ channel: "email", address: d.address, reason, source: `resend:${type}:${d.deliveryId}` });
const ignored = (reason: string) => ({ status: 200, body: { handled: false, reason } });

describe("Resend webhooks (R-7, R-8)", () => {
  it("records bounces/complaints/suppressions, replays svix-id, accepts name/value tags, ignores non-suppression", async () => {
    const h = getH();
    for (const [type, reason, make] of [
      ["email.bounced", "bounce", (d: Delivery) => bounce(d)],
      ["email.complained", "complaint", (d: Delivery) => emailEvent("email.complained", d)],
      ["email.suppressed", "bounce", (d: Delivery) => emailEvent("email.suppressed", d)],
    ] as const) {
      const [d, before] = [await sent(h.a), await countActions(h, h.a.tenantId)];
      expect([await deliver(make(d)), await supOf(h, h.a.tenantId, d.address!), await countActions(h, h.a.tenantId)])
        .toEqual([OK, [supRow(d, reason, type)], before + 1]);
    }
    const [d, id, before] = [await sent(h.b), newId(), await countActions(h, h.b.tenantId)];
    const u = await sent(h.a, { providerMessageId: null });
    for (const opts of [{ id }, { id }, { id, timestamp: NOW_S + 60 }]) expect(await deliver(bounce(d), opts)).toEqual(OK);
    const ev = bounce(u);
    ev.data.tags = [{ name: "zs_tenant", value: u.tenantId }, { name: "zs_delivery", value: u.deliveryId }] as never;
    expect([(await supOf(h, h.b.tenantId, d.address!)).length, await countActions(h, h.b.tenantId), await deliver(ev),
      (await supOf(h, h.a.tenantId, u.address!)).length]).toEqual([1, before + 1, OK, 1]);

    const [d2, snap0] = [await sent(h.a), await snapshot()];
    for (const [make, reason] of [[(x: Delivery) => bounce(x, "Transient"), "bounce_not_permanent"],
      [(x: Delivery) => bounce(x, "Undetermined"), "bounce_not_permanent"],
      [(x: Delivery) => emailEvent("email.delivered", x), "no_suppression"],
      [(x: Delivery) => emailEvent("email.opened", x), "no_suppression"]] as const)
      expect(await deliver(make(d2))).toEqual(ignored(reason));
    expect(await snapshot()).toEqual(snap0);
  });

  it("verifies signatures, rotation, webhook-* headers, body/size/null/malformed checks", async () => {
    const h = getH();
    const otherSecret = "whsec_" + Buffer.from(["other", "resend", "z".repeat(32)].join("-")).toString("base64");
    const [d, before] = [await sent(h.a), await snapshot()];
    const body = JSON.stringify(bounce(d));
    for (const [name, opts] of [
      ["unsigned", { unsigned: true }], ["wrong secret", { secret: otherSecret }],
      ["tampered body", { signedBody: body.replace(d.address!, "someone-else@haldenrowe.example") }],
      ["six minutes early", { timestamp: NOW_S - 360 }], ["six minutes late", { timestamp: NOW_S + 360 }],
      ["no v1 entry", { headers: { "svix-signature": "v2,AAAA" } }], ["bad timestamp", { headers: { "svix-timestamp": "soon" } }],
    ] as [string, PostOpts][]) expect(await post(body, opts), name).toEqual({ status: 401, body: UNAUTH_WEBHOOK });
    expectErr(await post("{not json"), 400, "ValidationFailed");
    expectErr(await deliver({ ...bounce(d), padding: "x".repeat(256 * 1024) }), 413, "ValidationFailed");
    for (const ev of [{ type: "contact.created", data: { id: randomUUID() } }, [], "text", { type: "email.delivered" }])
      expect(await deliver(ev)).toEqual(ignored("unread_event"));
    for (const type of ["email.bounced", "email.complained", "email.suppressed"])
      for (const ev of [{ type }, emailEvent(type, d, { to: 42 }), emailEvent(type, d, { bounce: "Permanent" })]) {
        const id = newId();
        expect([expectErr(await deliver(ev, { id }), 400, "ValidationFailed").message, reports.at(-1)])
          .toEqual(["Unreadable suppression event", { id, type, reason: "malformed_event" }]);
      }
    expect(await snapshot()).toEqual(before);

    const [d1, d2, d3, d4, d5, id2] = [await sent(h.a), await sent(h.a), await sent(h.a), await sent(h.a), await sent(h.a), newId()];
    const b2 = JSON.stringify(bounce(d2));
    expect([await deliver(bounce(d1), { secret: PREVIOUS_RESEND_WEBHOOK_SECRET }),
      await post(b2, { unsigned: true, headers: { "webhook-id": id2, "webhook-timestamp": String(NOW_S),
        "webhook-signature": signResendWebhook(RESEND_WEBHOOK_SECRET, id2, NOW_S, b2) } }),
      await deliver(emailEvent("email.bounced", d3, { bounce: null })),
      await deliver(emailEvent("email.bounced", d4, { bounce: { type: null } })),
      await deliver(emailEvent("email.complained", d5, { tags: null }))]).toEqual([OK, OK, OK, OK, ignored("untagged")]);
    expect((await listSuppressions(h, h.a.tenantId)).map((r) => r.address))
      .toEqual(expect.arrayContaining([d1.address, d2.address, d3.address]));
  });

  it("scopes tags, enforces two-tenant denial, reserves key prefix, retries DB errors, and 404s when off", async () => {
    const h = getH();
    const [d, fake, before] = [await sent(h.a), await sent(h.a, { provider: "fake" }), await snapshot()];
    for (const [name, ev, reason] of [
      ["untagged", emailEvent("email.bounced", d, { tags: undefined }), "untagged"],
      ["tags not ids", emailEvent("email.bounced", d, { tags: { zs_tenant: "acme", zs_delivery: "1" } }), "untagged"],
      ["unknown delivery", bounce({ ...d, deliveryId: randomUUID() }), "unknown_delivery"],
      ["unknown tenant", bounce({ ...d, tenantId: randomUUID() }), "unknown_delivery"], ["fake provider", bounce(fake), "unknown_delivery"],
      ["email_id mismatch", emailEvent("email.bounced", d, { email_id: randomUUID() }), "email_mismatch"],
      ["recipient mismatch", emailEvent("email.bounced", d, { to: ["someone-else@haldenrowe.example"] }), "recipient_mismatch"],
    ] as [string, unknown, string][]) expect(await deliver(ev), name).toEqual(ignored(reason));
    expect(await snapshot()).toEqual(before);

    const address = `shared-${randomUUID().slice(0, 8)}@haldenrowe.example`;
    const [dA, dB, snap2] = [await sent(h.a, { address }), await sent(h.b, { address }), await snapshot()];
    for (const ev of [bounce({ ...dB, tenantId: h.a.tenantId }), bounce({ ...dA, tenantId: h.b.tenantId })])
      expect(await deliver(ev)).toEqual(ignored("unknown_delivery"));
    expect([await snapshot(), await deliver(bounce(dB)), await supOf(h, h.b.tenantId, address),
      (await supOf(h, h.a.tenantId, address)).length, await countActions(h, h.a.tenantId),
      idempotencyKeySchema.safeParse("email-feedback:msg_1").success,
      (await call(h.app, "POST", "/v1/crm/contacts", { token: h.a.token, key: `email-feedback:${newId()}`,
        body: { displayName: "Ada", email: "ada@haldenrowe.example" } })).status])
      .toEqual([snap2, OK, [supRow(dB, "bounce", "email.bounced")], 0, snap2.actionsA, false, 400]);

    for (const sqlstate of ["55P03", "40001", "40P01", "57014"]) {
      const [dt, id] = [await sent(h.a), newId()];
      const restore = await injectFailTrigger(h.database.pool, "suppressions", "address", dt.address!, sqlstate);
      const first = await deliver(bounce(dt), { id });
      await restore();
      expectErr(first, 503, "Unavailable");
      expect([await supOf(h, dt.tenantId, dt.address!), await deliver(bounce(dt), { id }), await supOf(h, dt.tenantId, dt.address!)])
        .toEqual([[], OK, [supRow(dt, "bounce", "email.bounced")]]);
    }
    await withHarness(undefined, async (off) => {
      expectErr(await post(JSON.stringify({ type: "email.bounced", data: {} }), {}, off.app), 404, "NotFound");
    });
  }, 30_000);
});
