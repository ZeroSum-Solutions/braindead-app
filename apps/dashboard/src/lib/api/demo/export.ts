/** Demo owner export (data-export.md): the same start, limit, expiry and pages as the API, over the demo's own rows. */
import * as C from "@zs/contracts";
import type { ZsApi } from "../types";
import type { DemoBooking } from "./seed";
import { DEMO_OWNER, DEMO_RESOURCES, DEMO_STAFF } from "./seed";
import * as S from "./shared";

type Rows = { [F in C.ExportFile]: C.ExportRow<F>[] };
export interface DemoExportSource {
  contacts: ReadonlyMap<string, C.ContactRecord>; deals: ReadonlyMap<string, C.DealSummary>; bookings: ReadonlyMap<string, DemoBooking>;
  intakeItems: ReadonlyMap<string, C.IntakeItemRecord>; replies: ReadonlyMap<string, C.ReplyRecord>;
  links: ReadonlyMap<string, { contactId: string | null }>; outcomes: ReadonlyMap<string, { outcome: string }>;
  cancellations: ReadonlyMap<string, { cancelledAt: string; reason: string | null }>;
  pipelines: readonly C.PipelineSummary[]; profile: C.BusinessProfile; actions: readonly C.ActionLogEntry[];
}
/** `refuseExportReads`: the owner role was lost, and this page has not heard of it yet. */
export interface DemoExportControls { refuseExportReads(refusing: boolean): void }
/** Small pages, so the demo shows progress. */
const PAGE = 10;
const person = (id: string | null | undefined) => (id ? [DEMO_OWNER, DEMO_STAFF].find((p) => p.userId === id)?.email ?? id : null);

function rowsOf(s: DemoExportSource): Rows {
  const name = (id: string | null) => (id ? s.contacts.get(id)?.displayName ?? null : null);
  const actor = (a: C.ActionLogEntry["actor"]) => a.kind === "agent" ? `agent:${a.agent}` : a.kind === "seat" ? `seat:${a.seat}` : a.kind === "system" ? `system:${a.name}`
    : a.role === "staff" ? DEMO_STAFF.email : DEMO_OWNER.email;
  const p = s.profile, marks = p.factMarks;
  const fact = (key: string, label: string | null, value: string | null | undefined, mark?: { setBy: string; setAt: string }) =>
    value == null ? [] : [{ fact: key, label, value, setBy: person(mark?.setBy), setAt: mark?.setAt ?? null }];
  return {
    contacts: [...s.contacts.values()].map((c) => ({
      id: c.id, name: c.displayName, email: c.email, phone: c.phone,
      emailConsent: c.consent.email?.status ?? null, emailConsentSource: c.consent.email?.source ?? null,
      emailConsentAt: c.consent.email?.recordedAt ?? null, smsConsent: c.consent.sms?.status ?? null,
      smsConsentSource: c.consent.sms?.source ?? null, smsConsentAt: c.consent.sms?.recordedAt ?? null,
      emailStopped: null, smsStopped: null, createdAt: c.createdAt, updatedAt: c.updatedAt,
    })),
    deals: [...s.deals.values()].map((d) => {
      const pipeline = s.pipelines.find((x) => x.id === d.pipelineId);
      const stage = [...pipeline?.stages ?? [], ...pipeline?.archivedStages ?? []].find((x) => x.id === d.stageId);
      return {
        id: d.id, contactId: d.contactId, contactName: name(d.contactId), title: d.title, pipeline: pipeline?.name ?? null,
        stage: stage?.name ?? null, stageOutcome: stage?.outcome ?? null, valueMinor: d.value?.amountMinor ?? null,
        currency: d.value?.currency ?? null, leadSource: d.leadSource, wonAt: d.wonAt, createdAt: d.createdAt, updatedAt: d.updatedAt,
      };
    }),
    bookings: [...s.bookings.values()].map((b) => {
      const room = DEMO_RESOURCES.find((r) => r.id === b.resourceId), item = b.intakeItemId ? s.intakeItems.get(b.intakeItemId) : undefined;
      const contactId = item?.contactId ?? s.links.get(b.id)?.contactId ?? null, c = contactId ? s.contacts.get(contactId) : undefined;
      const cancelled = s.cancellations.get(b.id);
      return {
        id: b.id, resource: room?.name ?? null, timeZone: room?.timeZone ?? null, startsAt: b.startsAt, endsAt: b.endsAt, status: b.status,
        source: b.source, outcome: s.outcomes.get(b.id)?.outcome ?? null, customerContactId: contactId,
        customerName: c?.displayName ?? item?.submitted.name ?? b.contactName, customerEmail: c?.email ?? item?.submitted.email ?? null,
        customerPhone: c?.phone ?? item?.submitted.phone ?? null, customerNotes: item?.submitted.notes ?? null,
        cancelledAt: cancelled?.cancelledAt ?? null, cancelReason: cancelled?.reason ?? null, createdAt: b.createdAt,
      };
    }),
    replies: [...s.replies.values()].map((r) => ({
      id: r.id, contactId: r.contactId, contactName: name(r.contactId), channel: r.channel, subject: r.subject, body: r.body, status: r.status,
      draftedBy: r.draftedBy.email ?? r.draftedBy.userId, approvedBy: r.approvedBy?.email ?? r.approvedBy?.userId ?? null,
      createdAt: r.createdAt, approvedAt: r.approvedAt, discardedAt: r.discardedAt, settledAt: r.settledAt, failureReason: null,
    })),
    "company-facts": [
      ...fact("displayName", null, p.displayName, marks.displayName), ...fact("legalName", null, p.legalName),
      ...fact("phone", null, p.phoneE164), ...fact("timeZone", null, p.timeZone, marks.timeZone), ...fact("currency", null, p.currency),
      ...fact("description", null, p.description, marks.description), ...fact("tone", null, p.tone, marks.tone),
      ...p.services.flatMap((x) => fact("service", null, x, marks.services)), ...p.policies.flatMap((x) => fact("policy", x.title, x.text, x)),
    ],
    approvals: s.actions.flatMap((a) => (a.approval ? [{
      id: a.approval.id, actionType: a.actionType, targetType: a.target.type, targetId: a.target.id, summary: "Send a reply",
      status: a.approval.status, requestedBy: actor(a.actor), requestedAt: a.createdAt, expiresAt: S.isoAt(Date.parse(a.createdAt), S.DAY_MS),
      decidedBy: DEMO_OWNER.email, decidedAt: a.createdAt, decisionNote: null, revokedBy: null, revokedAt: null, revokeNote: null,
      sendTo: null, executedActionId: a.id,
    }] : [])),
    actions: s.actions.map((a) => ({
      id: a.id, createdAt: a.createdAt, actionType: a.actionType, actor: actor(a.actor), targetType: a.target.type, targetId: a.target.id,
      approvalId: a.approval?.id ?? null, approvalStatus: a.approval?.status ?? null, outcome: a.outcome,
    })),
  };
}

export function createDemoExport(
  ctx: S.DemoCtx, source: () => DemoExportSource,
): Pick<ZsApi, "startExport" | "getExportPage"> & DemoExportControls {
  const starts = new Map<string, { at: number; userId: string }>(), ttlMs = C.EXPORT_TTL_MINUTES * S.MIN_MS;
  let refused = false;
  return {
    refuseExportReads(v) { refused = v; },
    startExport: (options) => ctx.idempotent(C.EXPORT_START_ACTION, {}, options, () => {
      S.requireOwner(ctx.actor);
      const at = ctx.now().getTime(), actionId = ctx.newId(), rows = rowsOf(source());
      if ([...starts.values()].filter((s) => s.at > at - S.DAY_MS).length >= C.EXPORT_DAILY_LIMIT) throw S.conflict("export_limit");
      starts.set(actionId, { at, userId: ctx.actor().userId });
      return { actionId, result: {
        startedAt: S.isoAt(at), expiresAt: S.isoAt(at, ttlMs), rows: Object.fromEntries(C.EXPORT_FILES.map((f) => [f, rows[f].length])),
      } };
    }),
    async getExportPage(exportId, file, after) {
      await ctx.wait(); S.requireOwner(ctx.actor); if (refused) throw S.forbidden();
      const start = starts.get(exportId);
      if (!start || start.userId !== ctx.actor().userId) throw S.notFound();
      if (ctx.now().getTime() >= start.at + ttlMs) throw S.conflict("export_expired");
      const rows: C.ExportPage["items"] = rowsOf(source())[file];
      if (file === "company-facts") return { file, items: rows, nextAfter: null };
      const left = [...rows].sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1)).filter((r) => !after || String(r.id) > after);
      const items = left.slice(0, PAGE);
      return { file, items, nextAfter: left.length > PAGE ? String(items.at(-1)!.id) : null };
    },
  };
}
