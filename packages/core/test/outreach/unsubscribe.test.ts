// outreach-sequencer.md OS-18: outreach unsubscribe tokens go through the existing suppression path.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createUnsubscribeSession, signUnsubscribeToken } from "../../src/index.js";
import { ADDR, campaignBody, createWorld, prospect, type World } from "./harness.js";

const SECRET = "outreach-unsubscribe-secret-0123456789";
let world: World;
let tenantA: string;
let tenantB: string;
let sendId: string;

beforeAll(async () => {
  world = await createWorld();
  [tenantA, tenantB] = [await world.tenant("A"), await world.tenant("B")];
  const mailbox = await world.mailbox(tenantA, ADDR);
  const sess = world.owner(tenantA, await world.member(tenantA, "owner"), [tenantA]);
  const campaign = (await sess.createCampaign(campaignBody([mailbox]), randomUUID())).result;
  await sess.importProspects(campaign.id, { prospects: [prospect(1, { email: "Pat@Acme.example" })] }, randomUUID());
  const pid = (await world.rows<{ id: string }>("SELECT id FROM outreach_prospects WHERE tenant_id=$1", [tenantA]))[0]!.id;
  sendId = randomUUID();
  await world.rows(
    "INSERT INTO outreach_sends (tenant_id,id,campaign_id,prospect_id,mailbox_id,step_number,status," +
    "recipient_address,subject,body,local_send_date,attempt_started_at,created_at,updated_at) " +
    "VALUES ($1,$2,$3,$4,$5,1,'uncertain','pat@acme.example','Hi','Body','2026-11-09',now(),now(),now())",
    [tenantA, sendId, campaign.id, pid, mailbox]);
});
afterAll(async () => { await world?.close(); });

const session = (allowed = [tenantA]) => createUnsubscribeSession(world.deps(allowed), { current: SECRET });
const token = (tenantId: string, deliveryId: string, secret = SECRET) => signUnsubscribeToken(secret, { tenantId, deliveryId });

describe("unsubscribe through an outreach send (OS-18)", () => {
  it("checks, suppresses with outreach source, replays repeats, and works off-allowlist", async () => {
    const link = token(tenantA, sendId);
    expect(await session().check(link)).toEqual({ valid: true });
    expect(await session([]).check(link)).toEqual({ valid: true });
    expect(await world.rows("SELECT 1 FROM suppressions WHERE tenant_id=$1", [tenantA])).toHaveLength(0);
    expect(await session().unsubscribe(link)).toEqual({ channel: "email", suppressed: true, changed: true });
    expect(await session().unsubscribe(link)).toEqual({ channel: "email", suppressed: true, changed: true });
    expect(await world.rows("SELECT channel,address,reason,source FROM suppressions WHERE tenant_id=$1", [tenantA]))
      .toEqual([{ channel: "email", address: "pat@acme.example", reason: "unsubscribe", source: `outreach:${sendId}` }]);
    expect(await world.rows("SELECT 1 FROM actions WHERE tenant_id=$1 AND action_type='suppression.record'", [tenantA])).toHaveLength(1);
  });

  it.each([
    ["forged", () => "zsu1_garbage"],
    ["wrong secret", () => token(tenantA, sendId, "another-secret-another-secret-12345")],
    ["missing send", () => token(tenantA, randomUUID())],
    ["cross-tenant id", () => token(tenantB, sendId)],
  ])("answers NotFound for %s", async (_label, makeToken) => {
    await expect(session().unsubscribe(makeToken())).rejects.toMatchObject({ code: "NotFound" });
    expect(await world.rows("SELECT 1 FROM suppressions WHERE tenant_id=$1", [tenantB])).toHaveLength(0);
  });
});
