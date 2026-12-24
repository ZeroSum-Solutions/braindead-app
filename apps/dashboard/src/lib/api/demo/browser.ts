/** Demo website tasks (browser-tasks.md BT-3, BT-9, BT-12): synthetic runs with fixed invoice PDFs. */
import * as C from "@zs/contracts";
import { runNotFound } from "../errors";
import type { WriteOptions } from "../types";
import * as S from "./shared";

export interface DemoBrowserControls { setGlobalBrowserKill(killed: boolean): void }
interface BrowserCtx extends S.DemoCtx { companyBudget(now: Date): C.CompanyBudget }
const STEP_PRICE_MICROS = 10, RUN_STEPS = 5, SEEDED_TARGET_ID = "5b7d9f1a-2c4e-4a6b-8d0f-1a2b3c4d5e6f";

export function createDemoBrowser(ctx: BrowserCtx) {
  const gate = S.createAgentGate<{ enabled: boolean; maxRunsPerDay: number; maxCostMicrosPerDay: number }>(
    ctx, { enabled: true, maxRunsPerDay: 5, maxCostMicrosPerDay: 5_000_000 },
  );
  const targets = new Map<string, C.BrowserTarget>(), runs = new Map<string, C.BrowserRun>();
  const details = new Map<string, { events: C.BrowserRunEvent[]; artifacts: C.BrowserArtifact[] }>();
  const seededAt = ctx.now().toISOString();
  targets.set(SEEDED_TARGET_ID, {
    id: SEEDED_TARGET_ID, name: "Cascade Dental Supply", taskKind: "supplier_invoice_download",
    allowedOrigins: ["https://portal.cascadesupply.example"], allowedPaths: ["/invoices"], assetPaths: [],
    signInPath: "/login", enabled: true, attestedBy: null, attestedAt: seededAt, revision: 1, updatedAt: seededAt, hasCredentials: true,
  });
  const since = (now: Date) => [...runs.values()].filter((r) => Date.parse(r.requestedAt) > now.getTime() - S.DAY_MS);
  const costToday = (now: Date) => since(now).reduce((sum, r) => sum + r.costMicros, 0);
  const blockedBy = (now: Date): C.BrowserStatus["blockedBy"] => {
    const { settings, killed, globalKilled } = gate.get(), company = ctx.companyBudget(now);
    return S.firstBlock([
      [globalKilled, "global_killed"], [!settings.enabled, "disabled"], [killed !== null, "tenant_killed"],
      [since(now).length >= settings.maxRunsPerDay, "daily_cap"], [costToday(now) + STEP_PRICE_MICROS > settings.maxCostMicrosPerDay, "cost_cap"],
      [company.spentMicros + STEP_PRICE_MICROS > company.capMicros, "company_budget"],
    ]);
  };
  const status = (): C.BrowserStatus => {
    const now = ctx.now();
    return {
      ...gate.statusBase(), blockedBy: blockedBy(now), runsToday: since(now).length,
      costTodayMicros: costToday(now), targets: S.clone([...targets.values()]),
    };
  };
  return {
    getBrowserStatus: async () => { await ctx.wait(); return status(); },
    updateBrowserSettings: (input: C.UpdateBrowserSettingsRequest, opts: WriteOptions) => S.runMutation(
      ctx, "browser.settings.update", input, opts, C.updateBrowserSettingsRequestSchema,
      ({ expectedRevision, ...next }) => { gate.save(next, expectedRevision); return status(); }, true,
    ),
    killBrowser: (input: { note?: string }, opts: WriteOptions) => S.runMutation(
      ctx, "browser.kill", input, opts, C.killBrowserRequestSchema, (req) => { gate.kill(req.note); return status(); },
    ),
    resumeBrowser: (opts: WriteOptions) => ctx.idempotent("browser.resume", {}, opts, () => { gate.resume(); return status(); }),
    saveBrowserTarget: (input: C.SaveBrowserTargetRequest, opts: WriteOptions) => S.runMutation(
      ctx, "browser.target.save", input, opts, C.saveBrowserTargetRequestSchema, (req) => {
        const now = ctx.now().toISOString(), existing = req.targetId ? targets.get(req.targetId) : undefined;
        if (req.targetId) S.checkRevision(existing?.revision ?? 0, req.expectedRevision);
        const target: C.BrowserTarget = {
          id: existing?.id ?? ctx.newId(), name: req.name, taskKind: req.taskKind, allowedOrigins: req.allowedOrigins,
          allowedPaths: req.allowedPaths, assetPaths: req.assetPaths, signInPath: req.signInPath, enabled: req.enabled,
          attestedBy: req.attestation ? ctx.actor().userId : existing?.attestedBy ?? null,
          attestedAt: req.attestation ? now : existing?.attestedAt ?? null, revision: (existing?.revision ?? 0) + 1,
          updatedAt: now, hasCredentials: Boolean(req.secretRef) || (existing?.hasCredentials ?? false),
        };
        targets.set(target.id, target);
        return S.clone(target);
      }, true,
    ),
    requestBrowserRun: (input: Pick<C.RequestBrowserRunRequest, "targetId" | "month">, opts: WriteOptions) => S.runMutation(
      ctx, "browser.run.request", input, opts, C.requestBrowserRunRequestSchema, (req) => {
        const now = ctx.now(), target = targets.get(req.targetId);
        const reason = blockedBy(now) ?? (!target?.enabled ? "target_disabled" : null), company = ctx.companyBudget(now);
        if (reason || !target) throw S.conflict(reason ?? "target_disabled");
        const at = now.toISOString(), id = ctx.newId();
        // BT-9: the run stops before the step the company budget has no room for. The files come with the fourth step.
        const steps = Math.min(RUN_STEPS, Math.floor((company.capMicros - company.spentMicros) / STEP_PRICE_MICROS));
        const artifacts: C.BrowserArtifact[] = (steps < 4 ? [] : [`${req.month}-001.pdf`, `${req.month}-002.pdf`]).map((name) => ({
          id: ctx.newId(), kind: "invoice_pdf", name, bytes: 48_000, sha256: "0".repeat(64), createdAt: at,
        }));
        const origin = target.allowedOrigins[0] ?? null, path = target.allowedPaths[0] ?? "/";
        const events = ([
          ["sign_in", target.signInPath], ["open", path], ["set_date_filter", path], ["download", path], ["stop", null],
        ] as const).slice(0, steps).map(([action, p], i): C.BrowserRunEvent => ({
          seq: i + 1, origin, path: p, action, screenshotRef: null, model: null,
          inputTokens: 0, outputTokens: 0, costMicros: 0, createdAt: at,
        }));
        const run: C.BrowserRun = {
          id, targetId: req.targetId, taskKind: target.taskKind,
          ...(steps < RUN_STEPS ? { status: "stopped", stopReason: "company_budget" } : { status: "completed", stopReason: null }),
          requestedBy: ctx.actor().userId, requestedAt: at, startedAt: at, finishedAt: at, month: req.month,
          maxSteps: req.maxSteps, deadlineMs: req.deadlineMs, maxCostMicros: req.maxCostMicros,
          steps, costMicros: steps * STEP_PRICE_MICROS, attempt: 1, artifactCount: artifacts.length,
        };
        runs.set(id, run); details.set(id, { events, artifacts });
        return S.clone(run);
      }, true,
    ),
    listBrowserRuns: async () => { await ctx.wait(); return S.clone([...runs.values()].sort(S.newestFirst((r) => r.requestedAt))); },
    async getBrowserRun(id: string): Promise<C.BrowserRunDetail> {
      await ctx.wait();
      const run = S.uuidGet(runs, id);
      if (!run) throw runNotFound();
      return S.clone({ run, ...details.get(id)! });
    },
    setGlobalBrowserKill: (v: boolean) => gate.setGlobal(v),
    browserSpend: costToday,
  };
}
