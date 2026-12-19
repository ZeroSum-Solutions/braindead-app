/** Demo website tasks (browser-tasks.md BT-3, BT-9, BT-12): synthetic runs with fixed invoice PDFs. */
import * as C from "@zs/contracts";
import { runNotFound } from "../errors";
import type { BrowserApi } from "../types";
import * as S from "./shared";

export type DemoBrowserContext = S.DemoCtx;
export interface DemoBrowserControls { setGlobalBrowserKill(killed: boolean): void }
const STEP_PRICE_MICROS = 10, SEEDED_TARGET_ID = "5b7d9f1a-2c4e-4a6b-8d0f-1a2b3c4d5e6f";

export function createDemoBrowser(ctx: DemoBrowserContext): BrowserApi & DemoBrowserControls {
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
    const { settings, killed, globalKilled } = gate.get();
    return S.firstBlock([
      [globalKilled, "global_killed"], [!settings.enabled, "disabled"], [killed !== null, "tenant_killed"],
      [since(now).length >= settings.maxRunsPerDay, "daily_cap"], [costToday(now) >= settings.maxCostMicrosPerDay, "cost_cap"],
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
    updateBrowserSettings: (input, opts) => S.runMutation(
      ctx, "browser.settings.update", input, opts, C.updateBrowserSettingsRequestSchema,
      ({ expectedRevision, enabled, maxRunsPerDay, maxCostMicrosPerDay }) => {
        gate.save({ enabled, maxRunsPerDay, maxCostMicrosPerDay }, expectedRevision);
        return status();
      }, true,
    ),
    killBrowser: (input, opts) => S.runMutation(
      ctx, "browser.kill", input, opts, C.killBrowserRequestSchema, (req) => { gate.kill(req.note); return status(); },
    ),
    resumeBrowser: (opts) => ctx.idempotent("browser.resume", {}, opts, () => { gate.resume(); return status(); }),
    saveBrowserTarget: (input, opts) => S.runMutation(
      ctx, "browser.target.save", input, opts, C.saveBrowserTargetRequestSchema, (req) => {
        const now = ctx.now().toISOString(), existing = req.targetId ? targets.get(req.targetId) : undefined;
        if (req.targetId && !existing) S.checkRevision(0, req.expectedRevision);
        if (existing) S.checkRevision(existing.revision, req.expectedRevision);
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
    requestBrowserRun: (input, opts) => S.runMutation(
      ctx, "browser.run.request", input, opts, C.requestBrowserRunRequestSchema, (req) => {
        const now = ctx.now(), target = targets.get(req.targetId);
        const reason = blockedBy(now) ?? (!target?.enabled ? "target_disabled" : null);
        if (reason || !target) throw S.conflict(reason ?? "target_disabled");
        const at = now.toISOString(), id = ctx.newId();
        const artifacts: C.BrowserArtifact[] = [`${req.month}-001.pdf`, `${req.month}-002.pdf`].map((name) => ({
          id: ctx.newId(), kind: "invoice_pdf", name, bytes: 48_000, sha256: "0".repeat(64), createdAt: at,
        }));
        const origin = target.allowedOrigins[0] ?? null, path = target.allowedPaths[0] ?? "/";
        const step = (seq: number, action: C.BrowserRunEvent["action"], pathOf: string | null): C.BrowserRunEvent => ({
          seq, origin, path: pathOf, action, screenshotRef: null, model: null,
          inputTokens: 0, outputTokens: 0, costMicros: 0, createdAt: at,
        });
        const events = [
          step(1, "sign_in", target.signInPath), step(2, "open", path),
          step(3, "set_date_filter", path), step(4, "download", path), step(5, "stop", null),
        ];
        const run: C.BrowserRun = {
          id, targetId: req.targetId, taskKind: target.taskKind, status: "completed", stopReason: null,
          requestedBy: ctx.actor().userId, requestedAt: at, startedAt: at, finishedAt: at, month: req.month,
          maxSteps: req.maxSteps, deadlineMs: req.deadlineMs, maxCostMicros: req.maxCostMicros,
          steps: events.length, costMicros: events.length * STEP_PRICE_MICROS, attempt: 1, artifactCount: artifacts.length,
        };
        runs.set(id, run); details.set(id, { events, artifacts });
        return S.clone(run);
      }, true,
    ),
    listBrowserRuns: async () => { await ctx.wait(); return S.clone([...runs.values()].sort(S.newestFirst((r) => r.requestedAt))); },
    async getBrowserRun(id): Promise<C.BrowserRunDetail> {
      await ctx.wait();
      const run = S.uuidGet(runs, id);
      if (!run) throw runNotFound();
      return S.clone({ run, ...details.get(id)! });
    },
    setGlobalBrowserKill: (v) => gate.setGlobal(v),
  };
}
