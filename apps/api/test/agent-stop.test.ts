// agents.md G-28 over HTTP as zs_runtime.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agentStopOutputSchema, agentStopStatusSchema } from "@zs/contracts";
import { agentActorId, seatActorId } from "@zs/core";
import { api, expectErr, tokenOf } from "./api-test-kit.js";
import { createApiHarness, NOW, signedInMember, type ApiHarness, type MemberSetup } from "./helpers.js";

const clock = { now: () => new Date(NOW) };
let h: ApiHarness, staff: MemberSetup;
beforeAll(async () => { h = await createApiHarness({ clock }); staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff"); });
afterAll(async () => { await h?.close(); });

it("lets staff stop, only an owner resume and release, and keeps tenants apart", async () => {
  // One message that an agent kind asked for, and one that a seat did.
  const queued = async (actor: string) => { const id = randomUUID(); await h.fixture.service((tx) => tx.query(`WITH a AS (INSERT INTO actions (tenant_id,id,actor_id,action_type,target,payload,idempotency_key,result,created_at)
      VALUES ($1,$2::uuid,$3,'agent.review.send','{}','{}',$2::uuid::text,'{}',$4) RETURNING id)
    INSERT INTO outbox (tenant_id,id,action_id,event_type,payload,created_at) SELECT $1,$2::uuid,id,'message.send_requested',$5,$4 FROM a`,
  [h.a.tenantId, id, actor, NOW, { messageId: id, contactId: randomUUID(), channel: "email", subject: "Hi" }])); return id; };
  const [message, other] = [await queued(agentActorId(h.a.tenantId)), await queued(seatActorId(h.a.tenantId, "assistant"))];
  const seen = { heldAt: NOW };
  const [a, s, b] = await Promise.all([h.a, staff, h.b].map(async (m) => api(h.app, await tokenOf(m, clock), "/v1/agents/stop")));
  expect(agentStopStatusSchema.parse((await a!.get("")).body)).toMatchObject({ stopped: false, revision: 0, heldCount: 0, held: [] });
  const key = randomUUID(), stopped = await s!.post("", { note: "Checking a reply" }, { key });
  expect(agentStopOutputSchema.parse(stopped.body).result).toMatchObject({ stopped: true, revision: 1, stoppedBy: staff.actorId, note: "Checking a reply" });
  expect((await s!.post("", { note: "Checking a reply" }, { key })).body).toEqual(stopped.body);
  expect((await s!.get("")).body).toMatchObject({ stopped: true, stoppedAt: NOW }); expect((await b!.get("")).body).toMatchObject({ stopped: false });
  expectErr(await s!.post("/resume", { expectedRevision: 1 }), 403, "Forbidden");
  expectErr(await s!.post(`/sends/${message}/release`, seen), 403, "Forbidden");
  expectErr(await a!.post("/resume", {}), 400, "ValidationFailed");
  expectErr(await a!.post("/resume", { expectedRevision: 2 }), 409, "Conflict", { reason: "stale_revision", currentRevision: 1 });
  expectErr(await a!.post(`/sends/${randomUUID()}/discard`, seen), 403, "Forbidden");
  expect((await s!.get("")).body).toMatchObject({ heldCount: 2, held: [message, other].sort().map((messageId) => ({ messageId, channel: "email", subject: "Hi", uncertain: false })) });
  expectErr(await a!.post(`/sends/${message}/release`, seen), 409, "Conflict", { reason: "agents_stopped" });
  expectErr(await s!.post(`/sends/${message}/discard`, {}), 400, "ValidationFailed");
  expectErr(await s!.post(`/sends/${message}/discard`, { heldAt: "2026-01-01T00:00:00.000Z" }), 409, "Conflict", { reason: "hold_changed" });
  expect(agentStopOutputSchema.parse((await a!.post("/resume", { expectedRevision: 1 })).body).result).toMatchObject({ stopped: false, revision: 2, stoppedAt: null });
  expectErr(await a!.post("/resume", { expectedRevision: 2 }), 409, "Conflict", { reason: "not_stopped" });
  expect((await s!.post(`/sends/${message}/discard`, seen)).body).toMatchObject({ result: { messageId: message, decision: "discarded" } });
  expectErr(await a!.post(`/sends/${message}/release`, seen), 409, "Conflict", { reason: "not_held" });
  expectErr(await s!.post(`/sends/${other}/release`, seen), 403, "Forbidden");
  expect((await a!.post(`/sends/${other}/release`, seen)).body).toMatchObject({ result: { messageId: other, decision: "released" } });
  expect((await a!.get("")).body).toMatchObject({ stopped: false, heldCount: 0 });
});
