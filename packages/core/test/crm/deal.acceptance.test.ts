import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Conflict, TenantDenied, ValidationFailed } from "@zs/contracts";
import type { ScopedDatabase } from "@zs/db";
import { createDeal, createOrFindContact, moveDealStage, setDealDetails } from "../../src/index.js";
import { inLosAngeles } from "../zoned.js";
import {
  contactCommand, createHarness, dealCommand, detailsCommand, expectFail, moveCommand, NOW, rejection, type Harness,
} from "./helpers.js";

let h: Harness, a: string, b: string, contactId: string;
let pipe: { pipelineId: string; stages: [string, string] }, otherPipe: { pipelineId: string; stages: [string, string] };
let foreign: { pipelineId: string; stages: [string, string]; contactId: string };
const T1 = "2026-10-01T08:00:00.000Z";

beforeAll(async () => {
  h = await createHarness();
  [a, b] = [h.fixture.a.tenantId, h.fixture.b.tenantId];
  [pipe, otherPipe] = [await h.seedPipeline(a), await h.seedPipeline(a)];
  contactId = (await createOrFindContact(contactCommand(a, { email: "deal@example.test" }), h.ctx(a))).result.contact.id;
  foreign = {
    ...(await h.seedPipeline(b)),
    contactId: (await createOrFindContact(contactCommand(b, { email: "deal@example.test" }), h.ctx(b))).result.contact.id,
  };
});
afterAll(async () => { await h?.close(); });

const mk = (p: Partial<Parameters<typeof dealCommand>[1]> = {}, now = T1, tid = a, db?: ScopedDatabase) =>
  createDeal(dealCommand(tid, { contactId, pipelineId: pipe.pipelineId, stageId: pipe.stages[0], title: "Consult", ...p }),
    h.ctx(tid, now, db));
const mv = (
  dealId: string, stageId: string, expectedRevision: number, pipelineId = pipe.pipelineId, now = NOW, tid = a, db?: ScopedDatabase,
) => moveDealStage(moveCommand(tid, { dealId, pipelineId, stageId, expectedRevision }), h.ctx(tid, now, db));
const readDeal = async (id: string) => (await h.q(
  "SELECT stage_id,revision::integer AS revision,updated_at FROM crm_deals WHERE tenant_id=$1 AND id=$2", [a, id]))[0];

describe("deal creation, clock range, and stage moves", () => {
  it("C-1/C-13/C-18: creates revision 1, rejects wrong-pipeline/foreign/duplicate IDs, frees foreign ID", async () => {
    const deal = (await mk({}, NOW)).result;
    expect(deal).toMatchObject({
      tenantId: a, contactId, pipelineId: pipe.pipelineId, stageId: pipe.stages[0], revision: 1, createdAt: NOW, updatedAt: NOW,
    });
    expect((await mk()).result.id).not.toBe(deal.id);
    expect(await rejection(mk({ stageId: otherPipe.stages[0], title: "Bad" }, NOW))).toBeInstanceOf(ValidationFailed);
    for (const payload of [
      { contactId: foreign.contactId }, { pipelineId: foreign.pipelineId, stageId: foreign.stages[0] },
      { stageId: foreign.stages[0] }, { contactId: foreign.contactId, stageId: otherPipe.stages[0] }, { contactId: randomUUID() },
    ]) expect(await rejection(mk({ ...payload, title: "X" }, NOW))).toBeInstanceOf(TenantDenied);
    await expectFail(mk({ dealId: deal.id, title: "Again" }, NOW), "Conflict", "id_in_use");
    expect((await mk({
      dealId: deal.id, contactId: foreign.contactId, pipelineId: foreign.pipelineId, stageId: foreign.stages[0], title: "B",
    }, NOW, b)).result).toMatchObject({ id: deal.id, tenantId: b, revision: 1 });
  });

  it("enforces UTC year 0001-9999 clock range across create, move, and details under LA timezone", async () => {
    const clk = "0001-01-01T00:00:00.000Z";
    await inLosAngeles(h.database, async (db) => {
      const d = (await mk({ title: "Old" }, clk, a, db)).result;
      expect(d).toMatchObject({ createdAt: clk, updatedAt: clk });
      expect((await mv(d.id, pipe.stages[1], 1, pipe.pipelineId, clk, a, db)).result)
        .toMatchObject({ revision: 2, createdAt: clk, updatedAt: clk });
      const dt = detailsCommand(a, { dealId: d.id, expectedRevision: 2, value: { amountMinor: 500, currency: "USD" }, leadSource: null });
      expect((await setDealDetails(dt, h.ctx(a, clk, db))).result).toMatchObject({ revision: 3, createdAt: clk, updatedAt: clk });
    });
    const deal = (await mk()).result, before = [await h.count("actions", a), await h.count("crm_deals", a)];
    for (const bad of ["0000-06-01T00:00:00.000Z", "+010000-01-01T00:00:00.000Z"]) {
      for (const fn of [
        () => mk({ title: "Bad" }, bad), () => mv(deal.id, pipe.stages[1], 1, pipe.pipelineId, bad),
        () => setDealDetails(detailsCommand(a, { dealId: deal.id, expectedRevision: 1, value: null, leadSource: null }), h.ctx(a, bad)),
      ]) expect(await rejection(fn())).toBeInstanceOf(ValidationFailed);
    }
    expect([await h.count("actions", a), await h.count("crm_deals", a), (await readDeal(deal.id))!.revision]).toEqual([...before, 1]);
  });

  it("C-14/C-15/C-16/C-19: increments revision, refuses stale/wrong/foreign moves, handles race, replay, and safe-int cap", async () => {
    const deal = (await mk()).result, ctx = h.ctx(a);
    expect((await mv(deal.id, pipe.stages[1], 1)).result).toEqual({ ...deal, stageId: pipe.stages[1], revision: 2, updatedAt: NOW });
    expect((await mv(deal.id, pipe.stages[1], 2)).result.revision).toBe(3);

    const before = [await readDeal(deal.id), await h.count("actions", a), await h.count("outbox", a)];
    const stale = await rejection(mv(deal.id, pipe.stages[0], 1, pipe.pipelineId, "2026-10-20T08:00:00.000Z"));
    expect(stale).toBeInstanceOf(Conflict);
    expect(stale).toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 3 } });
    expect([await readDeal(deal.id), await h.count("actions", a), await h.count("outbox", a)]).toEqual(before);

    const fresh = (await mk()).result;
    for (const [p, s, rev] of [[otherPipe.pipelineId, otherPipe.stages[1], 5], [pipe.pipelineId, otherPipe.stages[1], 1]] as const)
      expect(await rejection(mv(fresh.id, s, rev, p))).toBeInstanceOf(ValidationFailed);
    expect(await rejection(mv(fresh.id, foreign.stages[1], 5))).toBeInstanceOf(TenantDenied);
    const fErr = await rejection(mv(fresh.id, foreign.stages[1], 1, foreign.pipelineId, NOW, b));
    expect(fErr).toBeInstanceOf(TenantDenied);
    expect(fErr).not.toHaveProperty("details.currentRevision");
    expect((await readDeal(fresh.id))!.revision).toBe(1);

    const settled = await Promise.allSettled([pipe.stages[1], pipe.stages[0]].map((s) => mv(fresh.id, s, 1)));
    const failed = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected");
    expect([settled.length - failed.length, failed.length, (await readDeal(fresh.id))!.revision]).toEqual([1, 1, 2]);
    expect(failed[0]!.reason).toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 2 } });

    const rep = (await mk()).result;
    const rCmd = moveCommand(a, { dealId: rep.id, pipelineId: pipe.pipelineId, stageId: pipe.stages[1], expectedRevision: 1 });
    const r1 = await moveDealStage(rCmd, ctx);
    await mv(rep.id, pipe.stages[0], 2);
    expect([await moveDealStage(rCmd, ctx), r1.result.revision, (await readDeal(rep.id))!.revision]).toEqual([r1, 2, 3]);

    await h.q("UPDATE crm_deals SET revision=9007199254740991 WHERE tenant_id=$1 AND id=$2", [a, rep.id]);
    expect(await rejection(mv(rep.id, pipe.stages[1], 9007199254740990)))
      .toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 9007199254740991 } });
  });
});
