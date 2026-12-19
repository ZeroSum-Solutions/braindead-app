// activepieces.md W-1, W-2, W-5, W-9..W-13: endpoints, tokens, owner-only management, proposals.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AUTOMATION_LIMITS, automationActorId, Unauthenticated, webhookSigningSecret } from "../../src/index.js";
import {
  contactProposal, createAutomationHarness, DAY, errCode, errReason, hookUrl, KEY, OTHER_KEY, START, waitFor,
  type AutomationHarness,
} from "./helpers.js";

let h: AutomationHarness;
beforeAll(async () => { h = await createAutomationHarness(); });
afterAll(async () => { await h?.close(); });

const adminA = () => h.admin(h.a);
const adminB = () => h.admin(h.b);
const approve = (id: string) => h.session(h.a).approveApproval(id, {}, randomUUID());
const countRows = async (sql: string, params: unknown[]) => (await h.rows(sql, params)).length;

describe("webhook endpoints and access (W-1, W-2, W-5)", () => {
  it("creates endpoint with derived secret shown once, replays identically and stores no secret", async () => {
    const key = randomUUID();
    const created = await adminA().createEndpoint({ url: hookUrl(), events: ["lead.created", "deal.won"] }, key);
    expect(created.endpoint).toMatchObject({ enabled: true, revision: 1, secretVersion: 1, events: ["lead.created", "deal.won"] });
    expect(created.signingSecret).toBe(webhookSigningSecret(KEY, h.a.tenantId, created.endpoint.id, 1));
    expect(await adminA().createEndpoint({ url: hookUrl(), events: ["lead.created", "deal.won"] }, key).catch(errCode))
      .toBe("IdempotencyConflict");
    expect(await adminA().createEndpoint({ url: created.endpoint.url, events: ["lead.created", "deal.won"] }, key)).toEqual(created);
    const listed = await adminA().listEndpoints();
    expect(listed.items.find((i) => i.id === created.endpoint.id)).toEqual(created.endpoint);
    expect(JSON.stringify(listed)).not.toContain(created.signingSecret);
    const stored = JSON.stringify(await h.rows("SELECT * FROM webhook_endpoints WHERE tenant_id=$1", [h.a.tenantId]))
      + JSON.stringify(await h.rows("SELECT result FROM actions WHERE tenant_id=$1", [h.a.tenantId]));
    expect(stored).not.toContain(created.signingSecret.slice(6));
  });

  it.each(["http://hooks.haldenrowe.example/x", "https://169.254.169.254/x", "https://localhost/x", "http://127.0.0.1:9/x"])(
    "refuses private/plain-http URL %s", async (url) => {
      expect(await h.admin(h.a, h.a.ownerId, { current: KEY }, {}).createEndpoint({ url, events: ["lead.created"] }, randomUUID())
        .catch(errCode)).toBe("ValidationFailed");
    });

  it("updates under CAS, rotates with/without grace, and caps endpoints per tenant", async () => {
    const { endpoint } = await adminA().createEndpoint({ url: hookUrl(), events: ["booking.created"] }, randomUUID());
    const upd = await adminA().updateEndpoint(endpoint.id,
      { events: ["booking.created", "message.received"], description: "Zap", expectedRevision: 1 }, randomUUID());
    expect(upd).toMatchObject({ revision: 2, events: ["booking.created", "message.received"], description: "Zap" });
    const stale = await adminA().updateEndpoint(endpoint.id, { enabled: false, expectedRevision: 1 }, randomUUID()).catch((e) => e);
    expect([errCode(stale), errReason(stale)]).toEqual(["Conflict", "stale_revision"]);
    const rot = await adminA().rotateEndpointSecret(endpoint.id, {}, randomUUID());
    expect(rot.endpoint).toMatchObject({
      secretVersion: 2, previousSecretValidUntil: new Date(h.clock.now().getTime() + 1440 * 60_000).toISOString(),
    });
    expect(rot.signingSecret).toBe(webhookSigningSecret(KEY, h.a.tenantId, endpoint.id, 2));
    expect((await adminA().rotateEndpointSecret(endpoint.id, { graceMinutes: 0 }, randomUUID())).endpoint)
      .toMatchObject({ secretVersion: 3, previousSecretValidUntil: null });

    const have = (await adminB().listEndpoints()).items.length;
    for (let i = have; i < AUTOMATION_LIMITS.endpoints; i += 1)
      await adminB().createEndpoint({ url: hookUrl(), events: ["lead.created"] }, randomUUID());
    const over = await adminB().createEndpoint({ url: hookUrl(), events: ["lead.created"] }, randomUUID()).catch((e) => e);
    expect([errCode(over), errReason(over)]).toEqual(["Conflict", "endpoint_limit"]);
  });

  it("restricts admin ops to owners, blocks direct member actions, and isolates tenants (runtime role)", async () => {
    for (const actorId of [h.a.staffId, randomUUID(), h.b.ownerId]) {
      const a = h.admin(h.a, actorId);
      for (const fn of [
        () => a.createEndpoint({ url: hookUrl(), events: ["lead.created"] }, randomUUID()), () => a.listEndpoints(),
        () => a.createToken({ name: "Flow", scopes: ["contacts:propose"] }, randomUUID()), () => a.listTokens(),
      ]) expect(await fn().catch(errCode)).toBe("TenantDenied");
    }
    for (const actionType of ["webhook.endpoint.create", "automation.token.create", "automation.proposal.create"])
      expect(await h.session(h.a).requestApproval(
        { action: { actionType, target: { type: "approval", id: randomUUID() }, payload: {} }, summary: "Sneak" }, randomUUID())
        .catch(errCode)).toBe("ValidationFailed");

    const { endpoint } = await adminA().createEndpoint({ url: hookUrl(), events: ["lead.created"] }, randomUUID());
    const { token } = await adminA().createToken({ name: "Mine", scopes: ["contacts:propose"] }, randomUUID());
    expect((await adminB().listEndpoints()).items.map((i) => i.id)).not.toContain(endpoint.id);
    expect((await adminB().listTokens()).items.map((i) => i.id)).not.toContain(token.id);
    expect(await adminB().updateEndpoint(endpoint.id, { enabled: false, expectedRevision: 1 }, randomUUID()).catch(errCode))
      .toBe("TenantDenied");
    expect(await adminB().revokeToken(token.id, {}, randomUUID()).catch(errCode)).toBe("TenantDenied");
    for (const tbl of ["webhook_endpoints", "automation_tokens"])
      expect(await h.fixture.b.run(async (tx) => (await tx.query(`SELECT 1 FROM ${tbl} WHERE tenant_id=$1`, [h.a.tenantId])).rowCount))
        .toBe(0);
  });
});

describe("automation tokens and proposals (W-9..W-13)", () => {
  it("shows token once, handles key rotation, rejects forged/expired/revoked tokens", async () => {
    const created = await adminA().createToken({ name: "Lead flow", scopes: ["contacts:propose"], expiresInDays: 30 }, randomUUID());
    expect(created.token).toMatchObject({
      name: "Lead flow", scopes: ["contacts:propose"], actorId: automationActorId(h.a.tenantId, created.token.id),
    });
    const [inb, sec] = [h.inbound(), created.secret];
    const p = await inb.authenticate(`Bearer ${sec}`);
    expect(await inb.whoAmI(p)).toMatchObject({ tokenId: created.token.id, scopes: ["contacts:propose"] });
    const rotated = h.inbound({ current: OTHER_KEY, previous: KEY });
    expect((await rotated.authenticate(`Bearer ${sec}`)).tokenId).toBe(created.token.id);
    expect(await h.inbound({ current: OTHER_KEY }).authenticate(`Bearer ${sec}`).catch(errCode)).toBe("Unauthenticated");
    const forged = `${sec.slice(0, -2)}${sec.at(-2) === "A" ? "B" : "A"}${sec.at(-1)}`;
    for (const hdr of [undefined, "", sec, `Basic ${sec}`, `Bearer ${forged}`])
      expect(await inb.authenticate(hdr).catch(errCode), String(hdr)).toBe("Unauthenticated");
    h.clock.advance(31 * DAY);
    expect(await inb.authenticate(`Bearer ${sec}`).catch(errCode)).toBe("Unauthenticated");
    h.clock.set(START);
    await adminA().revokeToken(created.token.id, {}, randomUUID());
    expect([await inb.authenticate(`Bearer ${sec}`).catch(errCode),
      (await adminA().revokeToken(created.token.id, {}, randomUUID())).revokedAt])
      .toEqual(["Unauthenticated", new Date(START).toISOString()]);
  });

  it("proposes contact and booking; nothing exists until approved, overlap still decides, canonical summary", async () => {
    const { principal } = await h.mint(["contacts:propose"], h.a, { name: "Lead flow" });
    const [email, key, inb] = [`new-${randomUUID().slice(0, 8)}@haldenrowe.example`, randomUUID(), h.inbound()];
    const prop = await inb.propose(principal, contactProposal(email), key);
    expect(prop).toMatchObject({ action: "contact.upsert", standing: "pending", executed: false, target: { type: "contact" } });
    expect(await inb.propose(principal, { ...contactProposal(email) }, key)).toEqual(prop);
    expect(await countRows("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2", [h.a.tenantId, email])).toBe(0);
    const appr = await h.session(h.a).getApproval(prop.id);
    expect(appr).toMatchObject({
      actionType: "crm.contact.create-or-find", requestedBy: principal.actorId,
      payload: { email, consent: { email: null, sms: null }, mode: "interactive" },
      summary: `Automation token (Lead flow) proposes to add or find the customer ${email}`,
    });
    expect(await h.session(h.a, h.a.staffId).getApproval(prop.id).catch(errCode)).toBe("NotFound");
    expect((await approve(prop.id)).approval.result.standing).toBe("approved");
    expect(await countRows("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2", [h.a.tenantId, email])).toBe(1);
    expect(await inb.getProposal(principal, prop.id)).toMatchObject({ standing: "approved", executed: true });

    const { principal: bk } = await h.mint(["bookings:propose"], h.a, { name: "Bookings" });
    const inp = { resourceId: h.a.resourceId, startsAt: "2026-10-21T10:00:00.000Z" };
    const [b1, b2] = [await inb.propose(bk, { action: "booking.create", input: inp }, randomUUID()),
      await inb.propose(bk, { action: "booking.create", input: inp }, randomUUID())];
    expect(await countRows("SELECT 1 FROM bookings WHERE tenant_id=$1 AND id IN ($2,$3)",
      [h.a.tenantId, b1.target.id, b2.target.id])).toBe(0);
    await approve(b1.id);
    expect(await countRows("SELECT 1 FROM bookings WHERE tenant_id=$1 AND id=$2", [h.a.tenantId, b1.target.id])).toBe(1);
    expect(await approve(b2.id).catch(errCode)).toBe("Conflict");
    expect(await inb.getProposal(bk, b2.id)).toMatchObject({ standing: "approved", executed: false });
  });

  it("enforces scopes, own-proposal boundary, and refuses consent/unknown/reserved-key proposals", async () => {
    const [{ principal: c }, { principal: d }, inb] = [
      await h.mint(["contacts:propose"], h.a, { name: "C" }), await h.mint(["deals:propose"], h.a, { name: "D" }), h.inbound(),
    ];
    expect(await inb.propose(c, { action: "booking.create",
      input: { resourceId: h.a.resourceId, startsAt: "2026-10-22T10:00:00.000Z" } }, randomUUID()).catch(errCode)).toBe("TenantDenied");
    const cid = (await h.session(h.a).upsertContact(
      { email: `deal-${randomUUID().slice(0, 8)}@haldenrowe.example` }, randomUUID())).result.contact.id;
    const dp = await inb.propose(d, { action: "deal.create",
      input: { contactId: cid, pipelineId: h.a.pipelineId, stageId: h.a.openStage, title: "Kitchen refit" } }, randomUUID());
    expect(dp.action).toBe("deal.create");
    expect([await inb.getProposal(c, dp.id).catch(errCode), await inb.getProposal(d, randomUUID()).catch(errCode)])
      .toEqual(["NotFound", "NotFound"]);
    for (const [body, key] of [
      [{ action: "contact.upsert", input: { email: "x@haldenrowe.example", consent: { email: { status: "granted" } } } }, undefined],
      [{ action: "inbox.reply.send", input: {} }, undefined], [contactProposal(), "approval:abc"],
    ] as const) expect(await inb.propose(c, body, key ?? randomUUID()).catch(errCode)).toBe("ValidationFailed");
  });

  it("caps proposals, revokes pending ones, guards replay/whoami/getProposal and serializes revoke race (H-3)", async () => {
    const [{ token, principal }, inb] = [await h.mint(["contacts:propose"], h.a, { name: "Busy" }), h.inbound()];
    const made = await Promise.all(Array.from({ length: AUTOMATION_LIMITS.pendingProposalsPerToken },
      () => inb.propose(principal, contactProposal(), randomUUID())));
    const over = await inb.propose(principal, contactProposal(), randomUUID()).catch((e) => e);
    expect([errCode(over), errReason(over)]).toEqual(["Conflict", "proposal_limit"]);
    await adminA().revokeToken(token.id, {}, randomUUID());
    const statuses = await h.rows<{ status: string }>(
      "SELECT status FROM approvals WHERE tenant_id=$1 AND requested_by=$2", [h.a.tenantId, principal.actorId]);
    expect([statuses.length, new Set(statuses.map((r) => r.status))]).toEqual([made.length, new Set(["revoked"])]);
    for (const fn of [() => inb.propose(principal, contactProposal(), randomUUID()), () => inb.whoAmI(principal),
      () => inb.getProposal(principal, made[0]!.id)]) expect(await fn().catch(errCode)).toBe("Unauthenticated");

    const g = await h.mint(["contacts:propose"], h.a, { name: "Guarded" });
    const [k, body] = [randomUUID(), contactProposal()];
    const p1 = await inb.propose(g.principal, body, k);
    expect((await inb.propose(g.principal, body, k)).id).toBe(p1.id);
    expect(await inb.whoAmI(g.principal)).toMatchObject({ tokenId: g.token.id });
    expect((await inb.getProposal(g.principal, p1.id)).id).toBe(p1.id);
    await adminA().revokeToken(g.token.id, {}, randomUUID());
    for (const fn of [() => inb.propose(g.principal, body, k), () => inb.whoAmI(g.principal),
      () => inb.getProposal(g.principal, p1.id)]) expect(await fn().catch(errCode)).toBe("Unauthenticated");

    const r = await h.mint(["contacts:propose"], h.a, { name: "Race" });
    const rev = adminA().revokeToken(r.token.id, {}, randomUUID());
    const res = await Promise.allSettled(Array.from({ length: 8 }, () => inb.propose(r.principal, contactProposal(), randomUUID())));
    expect((await rev).revokedAt).not.toBeNull();
    expect(await countRows("SELECT 1 FROM approvals WHERE tenant_id=$1 AND requested_by=$2 AND status <> 'revoked'",
      [h.a.tenantId, r.principal.actorId])).toBe(0);
    for (const item of res) if (item.status === "rejected") expect(item.reason).toBeInstanceOf(Unauthenticated);
  });

  it("checks expiry and stamps proposal/action/event from clock read after token lock", async () => {
    h.clock.set(START);
    const { token, principal } = await h.mint(["contacts:propose"], h.a, { name: "Late", expiresInDays: 1 });
    h.clock.set(START + DAY - 1);
    const holder = await h.database.pool.connect();
    await holder.query("BEGIN");
    const pid = (await holder.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid FROM automation_tokens WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
      [h.a.tenantId, token.id])).rows[0]!.pid;
    let released = false;
    const release = async () => { if (!released) { released = true; await holder.query("ROLLBACK"); holder.release(); } };
    try {
      const outcome = h.inbound().propose(principal, contactProposal(), randomUUID()).then((v) => v, (e: unknown) => e);
      await waitFor(async () => Boolean((await h.database.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' "
        + "AND $1::int=ANY(pg_blocking_pids(pid))", [pid])).rowCount), "proposal waiting on token lock");
      h.clock.set(START + DAY);
      await release();
      expect(await outcome).toBeInstanceOf(Unauthenticated);
      expect(await countRows("SELECT 1 FROM approvals WHERE tenant_id=$1 AND requested_by=$2", [h.a.tenantId, principal.actorId])).toBe(0);
    } finally { await release(); h.clock.set(START); }

    const { secret } = await h.mint(["contacts:propose"], h.a, { name: "Ticking" });
    let at = START;
    const ticking = h.inbound({ current: KEY }, { clock: { now: () => new Date((at += 60_000)) } });
    const tp = await ticking.authenticate(`Bearer ${secret}`);
    const [body, key] = [{ ...contactProposal(), expiresInMinutes: 5 }, randomUUID()];
    const prop = await ticking.propose(tp, body, key);
    const [s] = await h.rows<{ requested_at: Date; expires_at: Date; action_at: Date; event_at: Date }>(
      `SELECT a.requested_at, a.expires_at, x.created_at AS action_at, o.created_at AS event_at
         FROM actions x JOIN outbox o ON o.tenant_id=x.tenant_id AND o.action_id=x.id
         JOIN approvals a ON a.tenant_id=x.tenant_id AND a.id::text=x.target->>'id'
        WHERE x.tenant_id=$1 AND x.action_type='automation.proposal.create' AND a.id=$2`, [h.a.tenantId, prop.id]);
    expect([s!.action_at, s!.event_at, s!.expires_at.getTime() - s!.requested_at.getTime()])
      .toEqual([s!.requested_at, s!.requested_at, 300_000]);
    expect(prop).toMatchObject({ requestedAt: s!.requested_at.toISOString(), expiresAt: s!.expires_at.toISOString() });
    expect(await ticking.propose(tp, body, key)).toEqual(prop);
    expect(await countRows("SELECT 1 FROM approvals WHERE tenant_id=$1 AND requested_by=$2", [h.a.tenantId, tp.actorId])).toBe(1);
    h.clock.set(START);
  });
});
