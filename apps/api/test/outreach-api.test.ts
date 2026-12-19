// outreach-sequencer.md OS-1, OS-22, OS-23 over HTTP (no Gmail involved).
import { randomUUID } from "node:crypto";
import {
  apiErrorBodySchema, OUTREACH_ERROR_CODES, outreachCampaignDetailSchema, outreachCampaignListSchema,
  outreachCampaignOutputSchema, outreachMailboxListSchema, outreachProspectPageSchema,
} from "@zs/contracts";
import { generateSealKeyPair } from "@zs/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, createApiHarness, signedInMember, type ApiHarness, type MemberSetup } from "./helpers.js";
import { campaignBody, seedOutreachMailbox } from "./outreach-shared.js";

const P = "/v1/outreach", C = `${P}/campaigns`, MB = `${P}/mailboxes`;
let h: ApiHarness, unlisted: ApiHarness, staff: MemberSetup, mailboxA: string, mailboxB: string, serial = 0;
const allowed: string[] = [], pubKey = generateSealKeyPair().publicKey;
const errOf = (r: { body: unknown }) => apiErrorBodySchema.parse(r.body).error;
const api = (m: string, p: string, body?: unknown, tok = h.a.token, key: string | undefined = randomUUID(), app = h.app) =>
  call(app, m, p, { token: tok, ...(key ? { key } : {}), ...(body === undefined ? {} : { body }) });
const rows = (n: number) => Array.from({ length: n }, () => ({
  email: `pat${++serial}@acme${serial}.example`, firstName: `Pat${serial}`, company: `Acme ${serial}`, industry: "Plumbing",
}));
const draft = async () => {
  const r = await api("POST", C, campaignBody(mailboxA)); expect(r.status).toBe(201);
  return outreachCampaignOutputSchema.parse(r.body).result;
};
type Req = readonly [string, string, unknown?];
const checkAll = async (reqs: readonly Req[], status: number, tok: string, key?: string, app = h.app, code?: string) => {
  for (const [m, p, b] of reqs) {
    const r = await api(m, p, b, tok, key, app);
    expect(r.status, `${m} ${p}`).toBe(status);
    if (code) expect(errOf(r).code).toBe(code);
  }
};

beforeAll(async () => {
  h = await createApiHarness({ outreach: { tenants: allowed } }); allowed.push(h.a.tenantId, h.b.tenantId);
  staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
  mailboxA = await seedOutreachMailbox(h, h.a.tenantId, "owner-a@zerosum-solutions.com", pubKey);
  mailboxB = await seedOutreachMailbox(h, h.b.tenantId, "other@zerosum-solutions.com", pubKey);
  unlisted = await createApiHarness({ outreach: { tenants: [] } });
});
afterAll(async () => { await h?.close(); await unlisted?.close(); });

describe("owner routes and limits (OS-22)", () => {
  it("allows >64 KiB only on prospect import, replays create, and rejects unknown variable", async () => {
    const created = await draft(), pad = "x".repeat(90);
    const many = Array.from({ length: 450 }, () => ({
      email: `big${++serial}@acme${serial}.example`, firstName: `Pat${serial}`,
      company: `Acme ${serial}`, industry: pad, website: `https://${pad}.example`,
    }));
    expect(JSON.stringify({ prospects: many }).length).toBeGreaterThan(64 * 1024);
    expect((await api("POST", `${C}/${created.id}/prospects`, { prospects: many })).status).toBe(200);
    expect((await api("POST", C, campaignBody(mailboxA, { name: "N".repeat(70 * 1024) }))).status).toBe(413);

    const key = randomUUID(), first = await api("POST", C, campaignBody(mailboxA), h.a.token, key);
    expect(await api("POST", C, campaignBody(mailboxA), h.a.token, key)).toMatchObject({ status: 201, body: first.body });
    const bad = await api("POST", C, campaignBody(mailboxA, { steps: [{ subject: "Hi {{nope}}", body: "Hello", delayBusinessDays: 0 }] }));
    expect([bad.status, JSON.stringify(bad.body).includes("unknown_variable")]).toEqual([400, true]);
  });

  it("runs full lifecycle and hides mailbox secrets", async () => {
    const c = await draft(), cUrl = `${C}/${c.id}`;
    expect(c).toMatchObject({ name: "Spring outreach", status: "draft", mailboxIds: [mailboxA] });
    const imp = await api("POST", `${cUrl}/prospects`, {
      prospects: [...rows(3), { email: "not-an-email", firstName: "X", company: "Y" }],
    });
    expect(imp).toMatchObject({
      status: 200, body: { result: { imported: 3, excluded: 0, rejected: [{ index: 3, reason: "invalid_email" }] } },
    });
    const rej = (imp.body as { result: { rejected: { reason: string }[] } }).result.rejected;
    for (const r of rej) expect(OUTREACH_ERROR_CODES).toContain(r.reason);

    const asked = await api("POST", `${cUrl}/activation`); expect(asked.status).toBe(201);
    expect((await api("GET", cUrl)).body).toMatchObject({ campaign: { status: "draft" } });
    expect((await api("POST", `/v1/approvals/${(asked.body as { approvalId: string }).approvalId}/approve`, {})).status).toBe(200);

    const det = outreachCampaignDetailSchema.parse((await api("GET", cUrl)).body);
    expect([det.campaign.status, det.steps.length, Object.values(det.prospectCounts).reduce((a, b) => a + b, 0)]).toEqual(["active", 2, 3]);
    expect(outreachCampaignListSchema.parse((await api("GET", C)).body).items.map((i) => i.id)).toContain(c.id);

    const p1 = outreachProspectPageSchema.parse((await api("GET", `${cUrl}/prospects?limit=2`)).body);
    const p2Url = `${cUrl}/prospects?limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`;
    const p2 = outreachProspectPageSchema.parse((await api("GET", p2Url)).body);
    expect([p1.items.length, p1.nextCursor !== null, p2.items.length, p2.nextCursor]).toEqual([2, true, 1, null]);
    expect(outreachProspectPageSchema.parse((await api("GET", `${cUrl}/prospects?status=pending`)).body).items).toEqual([]);
    expect(await api("POST", `${P}/prospects/${p1.items[0]!.id}/stop`))
      .toMatchObject({ status: 200, body: { result: { status: "stopped" } } });
    expect(outreachCampaignOutputSchema.parse((await api("POST", `${cUrl}/pause`)).body).result)
      .toMatchObject({ status: "paused", pausedReason: "owner" });

    const boxes = await api("GET", MB);
    expect([boxes.status, outreachMailboxListSchema.parse(boxes.body).items.map((i) => i.email)])
      .toEqual([200, ["owner-a@zerosum-solutions.com"]]);
    expect(JSON.stringify(boxes.body)).not.toMatch(/zsg1|sealed|history|lease/);
  });
});

describe("keys, roles, tenant isolation and allowlist (OS-1, OS-22)", () => {
  it("enforces Idempotency-Key (400), staff (403), cross-tenant (404/400), and allowlist (404)", async () => {
    const c = await draft(), cUrl = `${C}/${c.id}`;
    await api("POST", `${cUrl}/prospects`, { prospects: rows(1) });
    const pid = outreachProspectPageSchema.parse((await api("GET", `${cUrl}/prospects`)).body).items[0]!.id;
    const writes: Req[] = [
      ["POST", C, campaignBody(mailboxA)], ["POST", `${cUrl}/prospects`, { prospects: rows(1) }],
      ["POST", `${cUrl}/activation`], ["POST", `${cUrl}/pause`], ["POST", `${P}/prospects/${pid}/stop`],
    ];
    await checkAll(writes, 400, h.a.token, "");
    await checkAll([["GET", C], ["GET", cUrl], ["GET", `${cUrl}/prospects`], ["GET", MB], ...writes.slice(0, 4)], 403, staff.token);
    await checkAll([["GET", cUrl], ["GET", `${cUrl}/prospects`], ...writes.slice(1)], 404, h.b.token);
    expect(outreachCampaignListSchema.parse((await api("GET", C, undefined, h.b.token)).body).items.map((i) => i.id)).not.toContain(c.id);
    expect(outreachMailboxListSchema.parse((await api("GET", MB, undefined, h.b.token)).body).items.map((m) => m.id)).toEqual([mailboxB]);
    expect((await api("POST", C, campaignBody(mailboxA), h.b.token)).status).toBe(400);

    await checkAll([
      ["GET", C], ["POST", C, campaignBody(mailboxA)], ["GET", `${C}/${randomUUID()}`],
      ["POST", `${C}/${randomUUID()}/activation`], ["GET", MB],
    ], 404, unlisted.a.token, randomUUID(), unlisted.app, "NotFound");
    expect(await unlisted.fixture.service((tx) => tx.query("SELECT 1 FROM outreach_campaigns"))).toMatchObject({ rowCount: 0 });
  });

  it("has no outreach routes when the API has no allowlist", async () => {
    const bare = await createApiHarness();
    try { expect((await call(bare.app, "GET", C, { token: bare.a.token })).status).toBe(404); } finally { await bare.close(); }
  });
});
