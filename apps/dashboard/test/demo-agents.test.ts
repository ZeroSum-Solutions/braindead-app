// agents.md G-2..G-15: follow-up agent rules in the demo adapter.
import { describe, expect, it } from "vitest";
import { followUpRunDetailSchema, followUpRunPageSchema, followUpStatusSchema } from "@zs/contracts";
import { isSettingsChanged } from "../src/lib/api/errors";
import { DEMO_AGENT_ACTOR_ID, DEMO_FOLLOW_UP_SUBJECT, DEMO_OWNER, DEMO_STAFF } from "../src/lib/api/demo/seed";
import { demoKit, fail } from "./dashboard-kit";

const settingsOf = async (api: ReturnType<typeof demoKit>["api"]) => {
  const s = await api.getFollowUpStatus(); return { ...s.settings, expectedRevision: s.revision };
};

describe("demo adapter: follow-up agent", () => {
  it("reports status, blocker order, run paging, drafting, kill/cap/cost/model-missing (G-15)", async () => {
    const status = followUpStatusSchema.parse(await demoKit().api.getFollowUpStatus());
    expect(status).toMatchObject({ revision: 2, killed: null, globalKilled: false, canDraft: true, blockedBy: null,
      settings: { enabled: true, timeZone: "America/New_York", quietStartMinute: 1260, quietEndMinute: 480 } });
    const q = demoKit(new Date("2026-10-19T06:00:00.000Z")); // 02:00 NY
    expect((await q.api.getFollowUpStatus()).blockedBy).toBe("quiet_hours");
    await q.api.killFollowUp({}, q.key()); expect((await q.api.getFollowUpStatus()).blockedBy).toBe("tenant_killed");
    await q.api.updateFollowUpSettings({ ...(await settingsOf(q.api)), enabled: false }, q.key());
    expect((await q.api.getFollowUpStatus()).blockedBy).toBe("disabled");
    q.api.setGlobalAgentKill(true);
    expect(await q.api.getFollowUpStatus()).toMatchObject({ globalKilled: true, canDraft: false, blockedBy: "global_killed" });

    const { api, key } = demoKit();
    const first = await api.listFollowUpRuns({ limit: 2 });
    followUpRunPageSchema.parse({ ...first, limit: 2, offset: 0, nextOffset: null });
    expect([first.items.map((r) => r.status), first.items[1]]).toEqual([["completed", "stopped"],
      expect.objectContaining({ stopReason: "tenant_killed", considered: 0 })]);
    const rest = await api.listFollowUpRuns({ cursor: first.nextCursor! });
    expect([rest.nextCursor, rest.items.length,
      followUpRunDetailSchema.parse(await api.getFollowUpRun(rest.items[0]!.id)).decisions.map((d) => d.outcome),
      (await api.getFollowUpRun(first.items[0]!.id)).decisions.map((d) => d.reason)])
      .toEqual([null, 1, ["drafted"], ["answered", "answered"]]);
    for (const id of ["00000000-0000-4000-8000-999999999999", "../x"]) {
      expect(await fail(api.getFollowUpRun(id))).toMatchObject({ kind: "not_found" });
    }

    expect(await api.getFollowUpStatus()).toMatchObject({ costSpentMicros: 0, costCapMicros: 1_000_000, costWarning: false });
    const run = followUpRunDetailSchema.parse(await api.startFollowUpRun(key()));
    expect(run).toMatchObject({ status: "completed", requestedBy: DEMO_OWNER.userId, considered: 1, drafted: 1, skipped: 0 });
    const [dec] = run.decisions, linnea = (await api.listThreads({ limit: 100 })).items.find((t) => t.contactId === dec!.contactId)!;
    const reply = (await api.getThread(linnea.id)).entries.find((e) => e.type === "reply");
    expect([linnea.name, linnea.drafts]).toEqual(["Linnea Castellanos", 1]);
    expect(reply?.type === "reply" && reply.reply).toMatchObject({ id: dec!.replyId, status: "draft",
      subject: DEMO_FOLLOW_UP_SUBJECT, draftedBy: { userId: DEMO_AGENT_ACTOR_ID, email: null }, approvedAt: null });
    expect(await api.startFollowUpRun(key())).toMatchObject({ status: "completed", considered: 0 });
    expect((await api.listFollowUpRuns()).items[0]!.id).not.toBe(run.id);
    const after = followUpStatusSchema.parse(await api.getFollowUpStatus());
    expect([after.costSpentMicros > 0, after.costSpentMicros % 87]).toEqual([true, 0]);
    await api.killFollowUp({ note: "Checking the wording" }, key());
    expect(await api.startFollowUpRun(key())).toMatchObject({ status: "stopped", stopReason: "tenant_killed",
      considered: 0, decisions: [] });
    await api.resumeFollowUp(key());
    await api.updateFollowUpSettings({ ...(await settingsOf(api)), maxDraftsPerDay: 1 }, key());
    expect((await api.getFollowUpStatus()).blockedBy).toBe("daily_cap");
    expect(await api.startFollowUpRun(key())).toMatchObject({ status: "stopped", stopReason: "daily_cap" });
    api.setFollowUpModel(false); expect(await fail(api.startFollowUpRun(key()))).toMatchObject({ kind: "not_found", status: 404 });
  });

  it("enforces staff permissions, actor listeners, CAS, validation before CAS, and idempotency", async () => {
    const { api, key } = demoKit();
    await api.startFollowUpRun(key());
    const draft = (await api.getFollowUpRun((await api.listFollowUpRuns()).items[0]!.id)).decisions[0]!;
    const seen: string[] = [], off = api.onActorChange(() => seen.push(api.currentActor().role));
    api.actAs("staff"); expect(api.currentActor()).toEqual({ role: "staff", userId: DEMO_STAFF.userId });
    const input = await settingsOf(api);
    expect(await fail(api.updateFollowUpSettings({ ...input, maxDraftsPerDay: 3 }, key())))
      .toMatchObject({ kind: "forbidden", status: 403 });
    expect(await fail(api.startFollowUpRun(key()))).toMatchObject({ kind: "forbidden" });
    expect(await fail(api.approveReply(draft.replyId!, key()))).toMatchObject({ kind: "forbidden" });
    const stopped = await api.killFollowUp({ note: "Wrong tone" }, key());
    expect(stopped).toMatchObject({ canDraft: false, blockedBy: "tenant_killed", killed: { by: DEMO_STAFF.userId, note: "Wrong tone" } });
    expect(await fail(api.resumeFollowUp(key()))).toMatchObject({ kind: "forbidden" });
    expect((await api.killFollowUp({ note: "Again" }, key())).killed).toEqual(stopped.killed);
    api.actAs("owner"); off(); api.actAs("staff"); expect(seen).toEqual(["staff", "owner"]);
    api.actAs("owner");
    expect(await api.resumeFollowUp(key())).toMatchObject({ killed: null, canDraft: true });
    expect(await api.approveReply(draft.replyId!, key())).toMatchObject({ status: "approved", approvedBy: DEMO_OWNER });

    const c = demoKit(), base = await settingsOf(c.api);
    c.api.editAgentSettingsElsewhere();
    const stale = await fail(c.api.updateFollowUpSettings({ ...base, waitHours: 48 }, c.key()));
    expect(isSettingsChanged(stale)).toBe(true);
    expect(stale).toMatchObject({ reason: "stale_revision", details: { currentRevision: 3 } });
    expect(await fail(c.api.updateFollowUpSettings({ ...base, maxDraftsPerDay: 0, expectedRevision: 3 }, c.key())))
      .toMatchObject({ kind: "validation", field: "maxDraftsPerDay" });
    expect(await c.api.updateFollowUpSettings({ ...(await settingsOf(c.api)), waitHours: 48 }, c.key()))
      .toMatchObject({ revision: 4, settings: { waitHours: 48, maxDraftsPerDay: 15 } });
    const k2 = demoKit(), once = k2.key(), fresh = await settingsOf(k2.api);
    const first = await k2.api.updateFollowUpSettings({ ...fresh, lookbackDays: 30 }, once);
    expect(await k2.api.updateFollowUpSettings({ ...fresh, lookbackDays: 30 }, once)).toEqual(first);
    expect(await fail(k2.api.updateFollowUpSettings({ ...fresh, lookbackDays: 31 }, once)))
      .toMatchObject({ reason: "idempotency_key_reused" });
    expect(k2.api.writeLog().filter((w) => w.operation === "agent.settings.update").map((w) => w.outcome))
      .toEqual(["applied", "replayed", "rejected"]);
  });
});
