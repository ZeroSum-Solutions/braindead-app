import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Conflict, TenantDenied, ValidationFailed } from "@zs/contracts";
import { createDeal, createOrFindContact, moveDealStage, setDealDetails } from "../../src/index.js";
import { inLosAngeles } from "../zoned.js";
import { contactCommand, createHarness, dealCommand, detailsCommand, moveCommand, NOW, rejection, type Harness } from "./helpers.js";

let h: Harness;
let a: string;
let b: string;
let contactId: string;
let pipe: { pipelineId: string; stages: [string, string] };
let otherPipe: { pipelineId: string; stages: [string, string] };
let foreign: { pipelineId: string; stages: [string, string]; contactId: string };
const T1 = "2026-10-01T08:00:00.000Z";

beforeAll(async () => {
  h = await createHarness();
  [a, b] = [h.fixture.a.tenantId, h.fixture.b.tenantId];
  [pipe, otherPipe] = [await h.seedPipeline(a), await h.seedPipeline(a)];
  contactId = (await createOrFindContact(contactCommand(a, { email: "deal@example.test" }), h.ctx(a))).result.contact.id;
  const bPipe = await h.seedPipeline(b);
  const bContact = (await createOrFindContact(contactCommand(b, { email: "deal@example.test" }), h.ctx(b))).result.contact.id;
  foreign = { ...bPipe, contactId: bContact };
});
afterAll(async () => { await h?.close(); });

const newDeal = async (now = T1) => (await createDeal(dealCommand(a, {
  contactId, pipelineId: pipe.pipelineId, stageId: pipe.stages[0], title: "Consult",
}), h.ctx(a, now))).result;
const readDeal = (id: string) => h.fixture.service(async (tx) => (await tx.query(
  "SELECT stage_id,revision::integer AS revision,updated_at FROM crm_deals WHERE tenant_id=$1 AND id=$2", [a, id])).rows[0]);

describe("deal creation, clock range, and stage moves", () => {
  it("C-1/C-13/C-18: creates revision 1, rejects wrong-pipeline/foreign/duplicate IDs, frees foreign ID", async () => {
    const deal = await newDeal(NOW);
    expect(deal).toMatchObject({
      tenantId: a, contactId, pipelineId: pipe.pipelineId, stageId: pipe.stages[0], revision: 1, createdAt: NOW, updatedAt: NOW,
    });
    expect((await newDeal()).id).not.toBe(deal.id);
    expect(await rejection(createDeal(dealCommand(a, {
      contactId, pipelineId: pipe.pipelineId, stageId: otherPipe.stages[0], title: "Bad",
    }), h.ctx(a)))).toBeInstanceOf(ValidationFailed);
    for (const payload of [
      { contactId: foreign.contactId, pipelineId: pipe.pipelineId, stageId: pipe.stages[0] },
      { contactId, pipelineId: foreign.pipelineId, stageId: foreign.stages[0] },
      { contactId, pipelineId: pipe.pipelineId, stageId: foreign.stages[0] },
      { contactId: foreign.contactId, pipelineId: pipe.pipelineId, stageId: otherPipe.stages[0] },
      { contactId: randomUUID(), pipelineId: pipe.pipelineId, stageId: pipe.stages[0] },
    ]) expect(await rejection(createDeal(dealCommand(a, { ...payload, title: "X" }), h.ctx(a)))).toBeInstanceOf(TenantDenied);
    expect(await rejection(createDeal(dealCommand(a, {
      dealId: deal.id, contactId, pipelineId: pipe.pipelineId, stageId: pipe.stages[0], title: "Again",
    }), h.ctx(a)))).toMatchObject({ code: "Conflict", details: { reason: "id_in_use" } });
    expect((await createDeal(dealCommand(b, {
      dealId: deal.id, contactId: foreign.contactId, pipelineId: foreign.pipelineId, stageId: foreign.stages[0], title: "B",
    }), h.ctx(b))).result).toMatchObject({ id: deal.id, tenantId: b, revision: 1 });
  });

  it("enforces UTC year 0001-9999 clock range across create, move, and details under LA timezone", async () => {
    const clk = "0001-01-01T00:00:00.000Z";
    const pId = pipe.pipelineId;
    await inLosAngeles(h.database, async (db) => {
      const d = (await createDeal(dealCommand(a, { contactId, pipelineId: pId, stageId: pipe.stages[0], title: "Old" }),
        h.ctx(a, clk, db))).result;
      expect(d).toMatchObject({ createdAt: clk, updatedAt: clk });
      const mv = moveCommand(a, { dealId: d.id, pipelineId: pId, stageId: pipe.stages[1], expectedRevision: 1 });
      expect((await moveDealStage(mv, h.ctx(a, clk, db))).result).toMatchObject({ revision: 2, createdAt: clk, updatedAt: clk });
      const dt = detailsCommand(a, { dealId: d.id, expectedRevision: 2, value: { amountMinor: 500, currency: "USD" }, leadSource: null });
      expect((await setDealDetails(dt, h.ctx(a, clk, db))).result).toMatchObject({ revision: 3, createdAt: clk, updatedAt: clk });
    });
    const deal = await newDeal();
    const before = [await h.count("actions", a), await h.count("crm_deals", a)];
    for (const bad of ["0000-06-01T00:00:00.000Z", "+010000-01-01T00:00:00.000Z"]) {
      for (const fn of [
        () => createDeal(dealCommand(a, { contactId, pipelineId: pId, stageId: pipe.stages[0], title: "Bad" }), h.ctx(a, bad)),
        () => moveDealStage(moveCommand(a, { dealId: deal.id, pipelineId: pId, stageId: pipe.stages[1], expectedRevision: 1 }),
          h.ctx(a, bad)),
        () => setDealDetails(detailsCommand(a, { dealId: deal.id, expectedRevision: 1, value: null, leadSource: null }), h.ctx(a, bad)),
      ]) expect(await rejection(fn())).toBeInstanceOf(ValidationFailed);
    }
    expect([await h.count("actions", a), await h.count("crm_deals", a), (await readDeal(deal.id))!.revision]).toEqual([...before, 1]);
  });

  it("C-14/C-15/C-16/C-19: increments revision, refuses stale/wrong/foreign moves, handles race, replay, and safe-int cap", async () => {
    const deal = await newDeal();
    const ctx = h.ctx(a);
    const mv1 = moveCommand(a, { dealId: deal.id, pipelineId: pipe.pipelineId, stageId: pipe.stages[1], expectedRevision: 1 });
    const first = await moveDealStage(mv1, h.ctx(a, NOW));
    expect(first.result).toEqual({ ...deal, stageId: pipe.stages[1], revision: 2, updatedAt: NOW });
    const mv2 = moveCommand(a, { dealId: deal.id, pipelineId: pipe.pipelineId, stageId: pipe.stages[1], expectedRevision: 2 });
    expect((await moveDealStage(mv2, h.ctx(a, NOW))).result.revision).toBe(3);

    const before = [await readDeal(deal.id), await h.count("actions", a), await h.count("outbox", a)];
    const stale = await rejection(moveDealStage(moveCommand(a, {
      dealId: deal.id, pipelineId: pipe.pipelineId, stageId: pipe.stages[0], expectedRevision: 1,
    }), h.ctx(a, "2026-10-20T08:00:00.000Z")));
    expect(stale).toBeInstanceOf(Conflict);
    expect(stale).toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 3 } });
    expect([await readDeal(deal.id), await h.count("actions", a), await h.count("outbox", a)]).toEqual(before);

    const fresh = await newDeal();
    for (const [p, s, rev] of [[otherPipe.pipelineId, otherPipe.stages[1], 5], [pipe.pipelineId, otherPipe.stages[1], 1]] as const) {
      expect(await rejection(moveDealStage(moveCommand(a, { dealId: fresh.id, pipelineId: p, stageId: s, expectedRevision: rev }), ctx)))
        .toBeInstanceOf(ValidationFailed);
    }
    const fMv = moveCommand(a, { dealId: fresh.id, pipelineId: pipe.pipelineId, stageId: foreign.stages[1], expectedRevision: 5 });
    expect(await rejection(moveDealStage(fMv, ctx))).toBeInstanceOf(TenantDenied);
    const bMv = moveCommand(b, { dealId: fresh.id, pipelineId: foreign.pipelineId, stageId: foreign.stages[1], expectedRevision: 1 });
    const fErr = await rejection(moveDealStage(bMv, h.ctx(b)));
    expect(fErr).toBeInstanceOf(TenantDenied);
    expect(fErr).not.toHaveProperty("details.currentRevision");
    expect((await readDeal(fresh.id))!.revision).toBe(1);

    const settled = await Promise.allSettled([pipe.stages[1], pipe.stages[0]].map((stageId) =>
      moveDealStage(moveCommand(a, { dealId: fresh.id, pipelineId: pipe.pipelineId, stageId, expectedRevision: 1 }), ctx)));
    const failed = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected");
    expect([settled.length - failed.length, failed.length]).toEqual([1, 1]);
    expect(failed[0]!.reason).toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 2 } });
    expect((await readDeal(fresh.id))!.revision).toBe(2);

    const rep = await newDeal();
    const rCmd = moveCommand(a, { dealId: rep.id, pipelineId: pipe.pipelineId, stageId: pipe.stages[1], expectedRevision: 1 });
    const r1 = await moveDealStage(rCmd, ctx);
    await moveDealStage(moveCommand(a, { dealId: rep.id, pipelineId: pipe.pipelineId, stageId: pipe.stages[0], expectedRevision: 2 }), ctx);
    expect(await moveDealStage(rCmd, ctx)).toEqual(r1);
    expect([r1.result.revision, (await readDeal(rep.id))!.revision]).toEqual([2, 3]);

    await h.fixture.service((tx) => tx.query("UPDATE crm_deals SET revision=9007199254740991 WHERE tenant_id=$1 AND id=$2", [a, rep.id]));
    expect(await rejection(moveDealStage(moveCommand(a, {
      dealId: rep.id, pipelineId: pipe.pipelineId, stageId: pipe.stages[1], expectedRevision: 9007199254740990,
    }), ctx))).toMatchObject({ code: "Conflict", details: { reason: "stale_revision", currentRevision: 9007199254740991 } });
  });
});
