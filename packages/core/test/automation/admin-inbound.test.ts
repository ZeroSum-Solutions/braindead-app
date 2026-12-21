// activepieces.md W-1, W-2, W-5, W-9..W-13: endpoints, tokens, owner-only management, proposals.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AUTOMATION_LIMITS, automationActorId, Unauthenticated, webhookSigningSecret } from "../../src/index.js";
import {
  contactProposal, DAY, errCode, errReason, hookUrl, KEY, OTHER_KEY, START, useAutomationSuite, waitFor,
} from "./helpers.js";

const s = useAutomationSuite();
const approve = (id: string) => s.sessA().approveApproval(id, {}, randomUUID());

describe("webhook endpoints and access (W-1, W-2, W-5)", () => {
  it("creates endpoint with derived secret shown once, replays identically and stores no secret", async () => {
    const key = randomUUID();
    const created = await s.adminA().createEndpoint({ url: hookUrl(), events: ["lead.created", "deal.won"] }, key);
    const listed = await s.adminA().listEndpoints();
    const stored = JSON.stringify(await s.rows("SELECT * FROM webhook_endpoints WHERE tenant_id=$1", [s.a.tenantId]))
      + JSON.stringify(await s.rows("SELECT result FROM actions WHERE tenant_id=$1", [s.a.tenantId]));
    expect([
      created.endpoint, created.signingSecret,
      await s.adminA().createEndpoint({ url: hookUrl(), events: ["lead.created", "deal.won"] }, key).catch(errCode),
      await s.adminA().createEndpoint({ url: created.endpoint.url, events: ["lead.created", "deal.won"] }, key),
      listed.items.find((i) => i.id === created.endpoint.id),
      JSON.stringify(listed).includes(created.signingSecret), stored.includes(created.signingSecret.slice(6)),
    ]).toEqual([
      expect.objectContaining({ enabled: true, revision: 1, secretVersion: 1, events: ["lead.created", "deal.won"] }),
      webhookSigningSecret(KEY, s.a.tenantId, created.endpoint.id, 1), "IdempotencyConflict", created, created.endpoint, false, false,
    ]);
  });

  it.each(["http://hooks.haldenrowe.example/x", "https://169.254.169.254/x", "https://localhost/x", "http://127.0.0.1:9/x"])(
    "refuses private/plain-http URL %s", async (url) => {
      const a = s.h.admin(s.a, s.a.ownerId, { current: KEY }, {});
      expect(await a.createEndpoint({ url, events: ["lead.created"] }, randomUUID()).catch(errCode)).toBe("ValidationFailed");
    });

  it("updates under CAS, rotates with/without grace, and caps endpoints per tenant", async () => {
    const { endpoint } = await s.adminA().createEndpoint({ url: hookUrl(), events: ["booking.created"] }, randomUUID());
    const upd = await s.adminA().updateEndpoint(endpoint.id,
      { events: ["booking.created", "message.received"], description: "Zap", expectedRevision: 1 }, randomUUID());
    const stale = await s.adminA().updateEndpoint(endpoint.id, { enabled: false, expectedRevision: 1 }, randomUUID()).catch((e) => e);
    const rot = await s.adminA().rotateEndpointSecret(endpoint.id, {}, randomUUID());
    const validUntil = new Date(s.h.clock.now().getTime() + 1440 * 60_000).toISOString();
    expect([upd, errCode(stale), errReason(stale), rot.endpoint, rot.signingSecret,
      (await s.adminA().rotateEndpointSecret(endpoint.id, { graceMinutes: 0 }, randomUUID())).endpoint]).toEqual([
      expect.objectContaining({ revision: 2, events: ["booking.created", "message.received"], description: "Zap" }),
      "Conflict", "stale_revision", expect.objectContaining({ secretVersion: 2, previousSecretValidUntil: validUntil }),
      webhookSigningSecret(KEY, s.a.tenantId, endpoint.id, 2),
      expect.objectContaining({ secretVersion: 3, previousSecretValidUntil: null }),
    ]);
    for (let i = (await s.adminB().listEndpoints()).items.length; i < AUTOMATION_LIMITS.endpoints; i += 1)
      await s.adminB().createEndpoint({ url: hookUrl(), events: ["lead.created"] }, randomUUID());
    const over = await s.adminB().createEndpoint({ url: hookUrl(), events: ["lead.created"] }, randomUUID()).catch((e) => e);
    expect([errCode(over), errReason(over)]).toEqual(["Conflict", "endpoint_limit"]);
  });

  it("restricts admin ops to owners, blocks direct member actions, and isolates tenants (runtime role)", async () => {
    for (const actorId of [s.a.staffId, randomUUID(), s.b.ownerId]) {
      const a = s.adminA(actorId);
      for (const fn of [
        () => a.createEndpoint({ url: hookUrl(), events: ["lead.created"] }, randomUUID()), () => a.listEndpoints(),
        () => a.createToken({ name: "Flow", scopes: ["contacts:propose"] }, randomUUID()), () => a.listTokens(),
      ]) expect(await fn().catch(errCode)).toBe("TenantDenied");
    }
    for (const actionType of ["webhook.endpoint.create", "automation.token.create", "automation.proposal.create"])
      expect(await s.sessA().requestApproval(
        { action: { actionType, target: { type: "approval", id: randomUUID() }, payload: {} }, summary: "Sneak" },
        randomUUID()).catch(errCode)).toBe("ValidationFailed");

    const { endpoint } = await s.adminA().createEndpoint({ url: hookUrl(), events: ["lead.created"] }, randomUUID());
    const { token } = await s.adminA().createToken({ name: "Mine", scopes: ["contacts:propose"] }, randomUUID());
    expect([
      (await s.adminB().listEndpoints()).items.map((i) => i.id).includes(endpoint.id),
      (await s.adminB().listTokens()).items.map((i) => i.id).includes(token.id),
      await s.adminB().updateEndpoint(endpoint.id, { enabled: false, expectedRevision: 1 }, randomUUID()).catch(errCode),
      await s.adminB().revokeToken(token.id, {}, randomUUID()).catch(errCode),
    ]).toEqual([false, false, "TenantDenied", "TenantDenied"]);
    for (const tbl of ["webhook_endpoints", "automation_tokens"])
      expect(await s.h.fixture.b.run(async (tx) =>
        (await tx.query(`SELECT 1 FROM ${tbl} WHERE tenant_id=$1`, [s.a.tenantId])).rowCount)).toBe(0);
  });
});

describe("automation tokens and proposals (W-9..W-13)", () => {
  it("shows token once, handles key rotation, rejects forged/expired/revoked tokens", async () => {
    const created = await s.adminA().createToken({ name: "Lead flow", scopes: ["contacts:propose"], expiresInDays: 30 }, randomUUID());
    const [inb, sec] = [s.inb(), created.secret];
    const p = await inb.authenticate(`Bearer ${sec}`);
    expect([created.token, await inb.whoAmI(p), (await s.inb({ current: OTHER_KEY, previous: KEY }).authenticate(`Bearer ${sec}`)).tokenId,
      await s.inb({ current: OTHER_KEY }).authenticate(`Bearer ${sec}`).catch(errCode)]).toEqual([
      expect.objectContaining({ name: "Lead flow", scopes: ["contacts:propose"],
        actorId: automationActorId(s.a.tenantId, created.token.id) }),
      expect.objectContaining({ tokenId: created.token.id, scopes: ["contacts:propose"] }), created.token.id, "Unauthenticated",
    ]);
    const forged = `${sec.slice(0, -2)}${sec.at(-2) === "A" ? "B" : "A"}${sec.at(-1)}`;
    for (const hdr of [undefined, "", sec, `Basic ${sec}`, `Bearer ${forged}`])
      expect(await inb.authenticate(hdr).catch(errCode), String(hdr)).toBe("Unauthenticated");
    s.adv(31 * DAY);
    expect(await inb.authenticate(`Bearer ${sec}`).catch(errCode)).toBe("Unauthenticated");
    s.set(START);
    await s.adminA().revokeToken(created.token.id, {}, randomUUID());
    expect([await inb.authenticate(`Bearer ${sec}`).catch(errCode),
      (await s.adminA().revokeToken(created.token.id, {}, randomUUID())).revokedAt])
      .toEqual(["Unauthenticated", new Date(START).toISOString()]);
  });

  it("proposes contact and booking; nothing exists until approved, overlap still decides, canonical summary", async () => {
    const { principal } = await s.mint(["contacts:propose"], s.a, { name: "Lead flow" });
    const [email, key, inb] = [`new-${randomUUID().slice(0, 8)}@haldenrowe.example`, randomUUID(), s.inb()];
    const prop = await inb.propose(principal, contactProposal(email), key);
    expect([prop, await inb.propose(principal, { ...contactProposal(email) }, key),
      await s.count("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2", [s.a.tenantId, email]),
      await s.sessA().getApproval(prop.id), await s.sessA(s.a.staffId).getApproval(prop.id).catch(errCode)]).toEqual([
      expect.objectContaining({ action: "contact.upsert", standing: "pending", executed: false,
        target: expect.objectContaining({ type: "contact" }) }),
      prop, 0, expect.objectContaining({ actionType: "crm.contact.create-or-find", requestedBy: principal.actorId,
        payload: expect.objectContaining({ email, consent: { email: null, sms: null }, mode: "interactive" }),
        summary: `Automation token (Lead flow) proposes to add or find the customer ${email}` }), "NotFound",
    ]);
    expect([(await approve(prop.id)).approval.result.standing,
      await s.count("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND normalized_email=$2", [s.a.tenantId, email]),
      await inb.getProposal(principal, prop.id)])
      .toEqual(["approved", 1, expect.objectContaining({ standing: "approved", executed: true })]);

    const { principal: bk } = await s.mint(["bookings:propose"], s.a, { name: "Bookings" });
    const inp = { resourceId: s.a.resourceId, startsAt: "2026-10-21T10:00:00.000Z" };
    const [b1, b2] = [await inb.propose(bk, { action: "booking.create", input: inp }, randomUUID()),
      await inb.propose(bk, { action: "booking.create", input: inp }, randomUUID())];
    expect(await s.count("SELECT 1 FROM bookings WHERE tenant_id=$1 AND id IN ($2,$3)",
      [s.a.tenantId, b1.target.id, b2.target.id])).toBe(0);
    await approve(b1.id);
    expect([await s.count("SELECT 1 FROM bookings WHERE tenant_id=$1 AND id=$2", [s.a.tenantId, b1.target.id]),
      await approve(b2.id).catch(errCode), await inb.getProposal(bk, b2.id)])
      .toEqual([1, "Conflict", expect.objectContaining({ standing: "approved", executed: false })]);
  });

  it("enforces scopes, own-proposal boundary, and refuses consent/unknown/reserved-key proposals", async () => {
    const [{ principal: c }, { principal: d }, inb] = [
      await s.mint(["contacts:propose"], s.a, { name: "C" }),
      await s.mint(["deals:propose"], s.a, { name: "D" }), s.inb(),
    ];
    const cid = (await s.sessA().upsertContact({ email: `deal-${randomUUID().slice(0, 8)}@haldenrowe.example` }, randomUUID()))
      .result.contact.id;
    const dp = await inb.propose(d, { action: "deal.create",
      input: { contactId: cid, pipelineId: s.a.pipelineId, stageId: s.a.openStage, title: "Kitchen refit" } }, randomUUID());
    expect([await inb.propose(c, { action: "booking.create",
      input: { resourceId: s.a.resourceId, startsAt: "2026-10-22T10:00:00.000Z" } }, randomUUID()).catch(errCode),
      dp.action, await inb.getProposal(c, dp.id).catch(errCode), await inb.getProposal(d, randomUUID()).catch(errCode)])
      .toEqual(["TenantDenied", "deal.create", "NotFound", "NotFound"]);
    for (const [body, key] of [
      [{ action: "contact.upsert", input: { email: "x@haldenrowe.example", consent: { email: { status: "granted" } } } }, undefined],
      [{ action: "inbox.reply.send", input: {} }, undefined], [contactProposal(), "approval:abc"],
    ] as const) expect(await inb.propose(c, body, key ?? randomUUID()).catch(errCode)).toBe("ValidationFailed");
  });

  it("caps proposals, revokes pending ones, guards replay/whoami/getProposal and serializes revoke race (H-3)", async () => {
    const [{ token, principal }, inb] = [await s.mint(["contacts:propose"], s.a, { name: "Busy" }), s.inb()];
    const made = await Promise.all(Array.from({ length: AUTOMATION_LIMITS.pendingProposalsPerToken },
      () => inb.propose(principal, contactProposal(), randomUUID())));
    const over = await inb.propose(principal, contactProposal(), randomUUID()).catch((e) => e);
    expect([errCode(over), errReason(over)]).toEqual(["Conflict", "proposal_limit"]);
    await s.adminA().revokeToken(token.id, {}, randomUUID());
    const statuses = await s.rows<{ status: string }>("SELECT status FROM approvals WHERE tenant_id=$1 AND requested_by=$2",
      [s.a.tenantId, principal.actorId]);
    expect([statuses.length, new Set(statuses.map((r) => r.status))]).toEqual([made.length, new Set(["revoked"])]);
    for (const fn of [() => inb.propose(principal, contactProposal(), randomUUID()), () => inb.whoAmI(principal),
      () => inb.getProposal(principal, made[0]!.id)]) expect(await fn().catch(errCode)).toBe("Unauthenticated");

    const [g, k, body] = [await s.mint(["contacts:propose"], s.a, { name: "Guarded" }), randomUUID(), contactProposal()];
    const p1 = await inb.propose(g.principal, body, k);
    expect([(await inb.propose(g.principal, body, k)).id, await inb.whoAmI(g.principal), (await inb.getProposal(g.principal, p1.id)).id])
      .toEqual([p1.id, expect.objectContaining({ tokenId: g.token.id }), p1.id]);
    await s.adminA().revokeToken(g.token.id, {}, randomUUID());
    for (const fn of [() => inb.propose(g.principal, body, k), () => inb.whoAmI(g.principal), () => inb.getProposal(g.principal, p1.id)])
      expect(await fn().catch(errCode)).toBe("Unauthenticated");

    const r = await s.mint(["contacts:propose"], s.a, { name: "Race" });
    const rev = s.adminA().revokeToken(r.token.id, {}, randomUUID());
    const res = await Promise.allSettled(Array.from({ length: 8 }, () => inb.propose(r.principal, contactProposal(), randomUUID())));
    expect([(await rev).revokedAt !== null,
      await s.count("SELECT 1 FROM approvals WHERE tenant_id=$1 AND requested_by=$2 AND status <> 'revoked'",
        [s.a.tenantId, r.principal.actorId])]).toEqual([true, 0]);
    for (const item of res) if (item.status === "rejected") expect(item.reason).toBeInstanceOf(Unauthenticated);
  });

  it("checks expiry and stamps proposal/action/event from clock read after token lock", async () => {
    s.set(START);
    const { token, principal } = await s.mint(["contacts:propose"], s.a, { name: "Late", expiresInDays: 1 });
    s.set(START + DAY - 1);
    const holder = await s.h.database.pool.connect();
    await holder.query("BEGIN");
    const pid = (await holder.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid FROM automation_tokens WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
      [s.a.tenantId, token.id])).rows[0]!.pid;
    let released = false;
    const release = async () => { if (!released) { released = true; await holder.query("ROLLBACK"); holder.release(); } };
    try {
      const outcome = s.inb().propose(principal, contactProposal(), randomUUID()).then((v) => v, (e: unknown) => e);
      await waitFor(async () => Boolean((await s.pool(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' "
        + "AND $1::int=ANY(pg_blocking_pids(pid))", [pid])).length), "proposal waiting on token lock");
      s.set(START + DAY); await release();
      expect([await outcome, await s.count("SELECT 1 FROM approvals WHERE tenant_id=$1 AND requested_by=$2",
        [s.a.tenantId, principal.actorId])]).toEqual([expect.any(Unauthenticated), 0]);
    } finally { await release(); s.set(START); }

    const { secret } = await s.mint(["contacts:propose"], s.a, { name: "Ticking" });
    let at = START;
    const ticking = s.inb({ current: KEY }, { clock: { now: () => new Date((at += 60_000)) } });
    const [tp, body, key] = [await ticking.authenticate(`Bearer ${secret}`), { ...contactProposal(), expiresInMinutes: 5 }, randomUUID()];
    const prop = await ticking.propose(tp, body, key);
    const [st] = await s.rows<{ requested_at: Date; expires_at: Date; action_at: Date; event_at: Date }>(
      `SELECT a.requested_at, a.expires_at, x.created_at AS action_at, o.created_at AS event_at FROM actions x
       JOIN outbox o ON o.tenant_id=x.tenant_id AND o.action_id=x.id
       JOIN approvals a ON a.tenant_id=x.tenant_id AND a.id::text=x.target->>'id'
       WHERE x.tenant_id=$1 AND x.action_type='automation.proposal.create' AND a.id=$2`, [s.a.tenantId, prop.id]);
    expect([st!.action_at, st!.event_at, st!.expires_at.getTime() - st!.requested_at.getTime(), prop, await ticking.propose(tp, body, key),
      await s.count("SELECT 1 FROM approvals WHERE tenant_id=$1 AND requested_by=$2", [s.a.tenantId, tp.actorId])]).toEqual([
      st!.requested_at, st!.requested_at, 300_000,
      expect.objectContaining({ requestedAt: st!.requested_at.toISOString(), expiresAt: st!.expires_at.toISOString() }), prop, 1,
    ]);
    s.set(START);
  });
});
