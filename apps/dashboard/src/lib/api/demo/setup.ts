/** Demo first-run setup (industry-templates.md IT-4, IT-6, IT-11). */
import * as C from "@zs/contracts";
import type { z } from "zod";
import { demoErrorBody, errorFromBody } from "../errors";
import type { WriteOptions } from "../types";
import type { DemoResource } from "./seed";
import * as S from "./shared";

export interface DemoSetupControls {
  applyTemplateElsewhere(templateId: C.IndustryTemplateId, timeZone?: string, facts?: C.SetupFacts): C.AppliedSetup;
}
interface SetupCtx extends S.DemoCtx {
  profileTimeZone(): string | null; confirmTimeZone(zone: string): void;
  confirmFacts(facts: C.SetupFacts, zone: string): void; addPipeline(pipeline: C.PipelineSummary): void;
  resources: DemoResource[]; bookingPages: C.BookingPageSummary[];
  seedWording(
    kind: C.TemplatedKind, draft: { channel: C.DeliveryChannel; subject: string | null; body: string; timingHours: number },
  ): string | null;
}
const PREVIEWS = C.INDUSTRY_TEMPLATE_IDS.map((id) => C.industryTemplatePreview(C.INDUSTRY_TEMPLATES[id]));
const pageKey = (id: string) => `zsb1_${id.replace(/-/g, "").padEnd(64, "0")}`;
const invalidZone = () => errorFromBody(422, demoErrorBody("ValidationFailed", { reason: "invalid_time_zone" }));

/** Mirrors PostgreSQL exact-case IANA check while accepting valid aliases like Asia/Kolkata or Etc/UTC. */
function zoneKnown(zone: string): boolean {
  if (!C.bookingTimeZoneSchema.safeParse(zone).success) return false;
  try {
    const resolved = new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
    return resolved === zone || resolved.toLowerCase() !== zone.toLowerCase();
  } catch { return false; }
}

export function createDemoSetup(ctx: SetupCtx) {
  let stored: { actionId: string; result: C.TemplateApplied; asked: Pick<C.ApplyTemplateRequest, "timeZone" | "facts"> } | null = null;
  const pageOp = async <Sch extends z.ZodType, R>(
    op: string, pageId: string, body: unknown, schema: Sch, opts: WriteOptions,
    fn: (page: C.BookingPageSummary, req: z.output<Sch>) => R,
  ) => {
    await S.ensureOwner(ctx);
    return ctx.idempotent(op, { pageId, ...(body as object) }, opts, () => {
      const page = S.uuidGet(ctx.bookingPages, pageId, (i) => i.id);
      if (!page) throw S.notFound();
      return fn(page, ctx.parse(schema, body));
    });
  };
  function create(template: C.IndustryTemplate, timeZone: string, facts?: C.SetupFacts) {
    if (facts) ctx.confirmFacts(facts, timeZone); else ctx.confirmTimeZone(timeZone);
    const pipelineId = ctx.newId();
    const stages = template.pipeline.stages.map((s, i) => ({ id: ctx.newId(), name: s.name, position: i, outcome: s.outcome }));
    ctx.addPipeline({ id: pipelineId, name: template.pipeline.name, stages, archivedStages: [] });
    const { resource } = template, hours: DemoResource["hours"] = {};
    for (const rule of facts ? C.weeklyFromHours(facts.hours) : resource.weekly) {
      if (rule.windows[0]) hours[rule.weekday] = [rule.windows[0].startMinute, rule.windows[0].endMinute];
    }
    const resourceId = ctx.newId(), bookingPageId = ctx.newId();
    ctx.resources.push({
      id: resourceId, name: resource.name, kind: "template", timeZone, hours,
      slotLengthMinutes: resource.slotLengthMinutes, slotStepMinutes: resource.slotStepMinutes,
      bufferBeforeMinutes: resource.bufferBeforeMinutes, bufferAfterMinutes: resource.bufferAfterMinutes,
      minimumNoticeMinutes: resource.minimumNoticeMinutes, bookingHorizonMinutes: resource.bookingHorizonMinutes,
    });
    ctx.bookingPages.push(S.buildBookingPage(bookingPageId, pageKey(bookingPageId), template.bookingPage.title,
      template.bookingPage.description ?? null, false, ctx.now().toISOString().slice(0, 7), [resourceId]));
    const messageTemplateIds = template.messages.flatMap((m) => {
      if (!template.recommendedAgents.includes(m.agentKind)) return [];
      const id = ctx.seedWording(m.agentKind, { channel: m.channel, subject: m.subject, body: m.body, timingHours: m.timingHours });
      return id ? [id] : [];
    });
    return {
      actionId: ctx.newId(), asked: { timeZone, facts },
      result: { templateId: template.id, templateVersion: template.version, timeZone, appliedAt: ctx.now().toISOString(),
        pipelineId, stageIds: stages.map((s) => s.id), resourceId, bookingPageId, messageTemplateIds },
    };
  }
  const answer = (replayed: boolean): C.ApplyTemplateResponse => {
    const { actionId, result } = stored!;
    return ctx.answer({ actionId, result, replayed });
  };
  const appliedView = (): C.AppliedSetup | null => {
    if (!stored) return null;
    const { result: r } = stored, page = ctx.bookingPages.find((i) => i.id === r.bookingPageId);
    return {
      templateId: r.templateId, templateVersion: r.templateVersion, appliedAt: r.appliedAt,
      pipelineId: r.pipelineId, resourceId: r.resourceId, bookingPageId: r.bookingPageId,
      bookingPageTitle: page?.title ?? C.INDUSTRY_TEMPLATES[r.templateId].bookingPage.title,
      bookingUrl: page?.bookingUrl ?? null, published: page?.published ?? false,
    };
  };
  return {
    getSetup: async () => {
      await ctx.wait();
      return { applied: appliedView(), timeZone: ctx.profileTimeZone(), templates: S.clone(PREVIEWS) };
    },
    async applyTemplate(input: C.ApplyTemplateRequest) {
      await ctx.waitToWrite();
      S.requireOwner(ctx.actor);
      const req = ctx.parse(C.applyTemplateRequestSchema, input);
      if (!C.isIndustryTemplateId(req.templateId)) throw S.notFound();
      if (!zoneKnown(req.timeZone)) throw invalidZone();
      if (stored) {
        if (stored.result.templateId !== req.templateId) throw S.conflict("template_already_applied");
        if (req.facts && !C.sameSetupFacts(req, stored.asked)) throw S.conflict("setup_facts_differ");
        return answer(true);
      }
      stored = create(C.INDUSTRY_TEMPLATES[req.templateId], req.timeZone, req.facts);
      return answer(false);
    },
    setBookingPagePublished: (pageId: string, published: boolean, opts: WriteOptions) => pageOp(
      "booking.page.set_published", pageId, { published }, C.setBookingPagePublishedRequestSchema, opts, (page, req) => {
        const changed = page.published !== req.published; page.published = req.published;
        return { pageId, published: page.published, changed };
      }),
    updateBookingPage: (pageId: string, changes: C.BookingPageChanges, opts: WriteOptions) => pageOp(
      "booking.page.update", pageId, { changes }, C.updateBookingPageRequestSchema, opts, (page, req) => {
        const title = req.changes.title ?? page.title;
        const description = "description" in req.changes ? req.changes.description ?? null : page.description;
        const changed = title !== page.title || description !== page.description;
        page.title = title; page.description = description;
        return { pageId, title, description, changed };
      }),
    applyTemplateElsewhere(templateId: C.IndustryTemplateId, timeZone = ctx.profileTimeZone() ?? S.DEMO_ZONE, facts?: C.SetupFacts) {
      if (!stored) stored = create(C.INDUSTRY_TEMPLATES[templateId], timeZone, facts); return appliedView()!;
    },
  };
}
