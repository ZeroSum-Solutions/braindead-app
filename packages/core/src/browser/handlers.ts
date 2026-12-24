// Owner browser task actions (BT-3, BT-9, BT-11, BT-12). `browser.submit` is deliberately absent (BT-11).
import {
  Conflict, NotFound, ValidationFailed, killBrowserCommandSchema, requestBrowserRunCommandSchema,
  resumeBrowserCommandSchema, saveBrowserTargetCommandSchema, updateBrowserSettingsCommandSchema,
  type Permission, type Target,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ActionHandler } from "../actions/dispatch.js";
import { readGlobalKilled } from "../agents/controls.js";
import { qOne, resolveOfType, resolveSettings, staleRevision, toggleKill } from "../agents/shared.js";
import { parseOrFail } from "../crm/rows.js";
import { toJson } from "../edge/dispatch-util.js";
import { requireMember } from "../members/access.js";
import { secretPrefix, type BrowserConfig } from "./config.js";
import { blockFigures, browserBlockReason, browserStatus, getBrowserRun, getTarget, loadSettings } from "./rows.js";

export const BROWSER_SETTINGS_ACTION = "browser.settings.update";
export const BROWSER_TARGET_SAVE_ACTION = "browser.target.save";
export const BROWSER_KILL_ACTION = "browser.kill";
export const BROWSER_RESUME_ACTION = "browser.resume";
export const BROWSER_RUN_REQUEST_ACTION = "browser.run.request";

export const BROWSER_MEMBER_PERMISSIONS: Readonly<Record<string, Permission>> = Object.freeze({
  [BROWSER_SETTINGS_ACTION]: "agents", [BROWSER_TARGET_SAVE_ACTION]: "agents",
  [BROWSER_KILL_ACTION]: "inbox.drafts", [BROWSER_RESUME_ACTION]: "agents", [BROWSER_RUN_REQUEST_ACTION]: "agents",
});

const browserOf = (config: unknown): BrowserConfig => {
  const b = (config as { browser?: BrowserConfig } | null)?.browser;
  if (!b) throw new NotFound();
  return b;
};
const resolveBrowserSettings = (tx: Transaction, t: Target) => resolveSettings(tx, t, "browser_settings");
const switchHandler = (
  kill: boolean, parse: (cmd: Parameters<ActionHandler["handle"]>[0]["command"]) => string | null,
): ActionHandler => ({
  resolveTarget: resolveBrowserSettings,
  async handle({ tx, command, binding, now, config }) {
    await requireMember(tx, binding.tenantId, binding.actorId, kill ? "inbox.drafts" : "agents");
    const note = parse(command);
    await tx.query("INSERT INTO browser_task_settings (tenant_id, updated_at) VALUES ($1,$2) ON CONFLICT (tenant_id) DO NOTHING",
      [binding.tenantId, now]);
    const cur = (await loadSettings(tx, binding.tenantId, true))!;
    await toggleKill(tx, "browser_task_settings", "tenant_id=$1", [binding.tenantId],
      kill, cur.killed_at !== null, now, binding.actorId, note, true);
    return { result: toJson(await browserStatus(tx, binding.tenantId, now, browserOf(config).stepModelReserveMicros)) };
  },
});

export const browserHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [BROWSER_SETTINGS_ACTION]: {
    resolveTarget: resolveBrowserSettings,
    async handle({ tx, command, binding, now, config }) {
      browserOf(config);
      await requireMember(tx, binding.tenantId, binding.actorId, "agents");
      const { payload: p } = parseOrFail(updateBrowserSettingsCommandSchema, command);
      const cur = await loadSettings(tx, binding.tenantId, true);
      const rev = cur?.revision ?? 0;
      if (p.expectedRevision !== rev) throw staleRevision(rev, "The browser settings changed; reload and try again");
      await tx.query(cur
        ? `UPDATE browser_task_settings SET enabled=$2, max_runs_per_day=$3, max_cost_micros_per_day=$4,
             revision=revision+1, updated_at=$5 WHERE tenant_id=$1`
        : "INSERT INTO browser_task_settings (tenant_id, enabled, max_runs_per_day, max_cost_micros_per_day, updated_at)" +
          " VALUES ($1,$2,$3,$4,$5)", [binding.tenantId, p.enabled, p.maxRunsPerDay, p.maxCostMicrosPerDay, now]);
      return { result: toJson(await browserStatus(tx, binding.tenantId, now, browserOf(config).stepModelReserveMicros)) };
    },
  },
  [BROWSER_TARGET_SAVE_ACTION]: {
    resolveTarget: resolveOfType("browser_target"),
    async handle({ tx, command, binding, now, config }) {
      const browser = browserOf(config);
      await requireMember(tx, binding.tenantId, binding.actorId, "agents");
      const { payload: p, target } = parseOrFail(saveBrowserTargetCommandSchema, command);
      if (p.targetId !== undefined && p.targetId !== target.id) throw new ValidationFailed("Target must equal the target ID");
      if (!browser.allowLoopback && p.allowedOrigins.some((o) => o.startsWith("http://")))
        throw new ValidationFailed("Targets must use https origins");
      const prefix = secretPrefix(binding.tenantId);
      if (p.secretRef && !p.secretRef.startsWith(prefix)) throw new ValidationFailed(`A secret reference must start with ${prefix}`);
      const existing = await qOne<{ revision: number }>(tx,
        "SELECT revision FROM browser_targets WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [binding.tenantId, target.id]);
      const args = [binding.tenantId, target.id, p.name, p.taskKind, p.allowedOrigins, p.allowedPaths, p.assetPaths, p.signInPath,
        p.enabled, p.enabled ? binding.actorId : null, p.enabled ? now : null, now];
      if (!existing && p.expectedRevision !== 0) throw staleRevision(0, "The target does not exist");
      if (existing && existing.revision !== p.expectedRevision) throw staleRevision(existing.revision, "The target changed; reload and try again");
      await tx.query(existing
        ? `UPDATE browser_targets SET name=$3, task_kind=$4, allowed_origins=$5, allowed_paths=$6, asset_paths=$7, sign_in_path=$8,
             enabled=$9, attested_by=$10, attested_at=$11, revision=revision+1, updated_at=$12 WHERE tenant_id=$1 AND id=$2`
        : `INSERT INTO browser_targets (tenant_id, id, name, task_kind, allowed_origins, allowed_paths, asset_paths, sign_in_path,
             enabled, attested_by, attested_at, revision, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,$12)`, args);
      if (p.secretRef === null)
        await tx.query("DELETE FROM browser_credentials WHERE tenant_id=$1 AND target_id=$2", [binding.tenantId, target.id]);
      else if (p.secretRef)
        await tx.query(`INSERT INTO browser_credentials (tenant_id, target_id, secret_ref, updated_at) VALUES ($1,$2,$3,$4)
          ON CONFLICT (tenant_id, target_id) DO UPDATE SET secret_ref=EXCLUDED.secret_ref, updated_at=EXCLUDED.updated_at`,
        [binding.tenantId, target.id, p.secretRef, now]);
      return { result: toJson((await getTarget(tx, binding.tenantId, target.id))!) };
    },
  },
  [BROWSER_KILL_ACTION]: switchHandler(true, (c) => parseOrFail(killBrowserCommandSchema, c).payload.note ?? null),
  [BROWSER_RESUME_ACTION]: switchHandler(false, (c) => { parseOrFail(resumeBrowserCommandSchema, c); return null; }),
  [BROWSER_RUN_REQUEST_ACTION]: {
    resolveTarget: resolveOfType("browser_run"),
    async handle({ tx, command, binding, now, config }) {
      const { stepModelReserveMicros } = browserOf(config);
      await requireMember(tx, binding.tenantId, binding.actorId, "agents");
      const { payload: p, target } = parseOrFail(requestBrowserRunCommandSchema, command);
      const settings = await loadSettings(tx, binding.tenantId, true);
      const globalKilled = await readGlobalKilled(tx, true);
      const refuse = (reason: string) => new Conflict("A browser task cannot start now", { reason });
      const early = browserBlockReason(settings, globalKilled);
      if (early) throw refuse(early);
      const found = await getTarget(tx, binding.tenantId, p.targetId);
      if (!found) throw new NotFound();
      if (!found.enabled || !found.attestedBy) throw refuse("target_disabled");
      const blocked = browserBlockReason(settings, false, await blockFigures(tx, binding.tenantId, now, stepModelReserveMicros));
      // BT-9: a run that cannot pay for one step would only use up one of the day's runs.
      if (p.maxCostMicros < stepModelReserveMicros && (!blocked || blocked === "company_budget")) throw refuse("cost_cap");
      if (blocked) throw refuse(blocked);
      await tx.query(
        `INSERT INTO browser_runs (tenant_id, id, target_id, task_kind, requested_by, requested_at, params,
           max_steps, deadline_ms, max_cost_micros) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)`,
        [binding.tenantId, target.id, found.id, found.taskKind, binding.actorId, now, JSON.stringify({ month: p.month }),
          p.maxSteps, p.deadlineMs, p.maxCostMicros]);
      return { result: toJson((await getBrowserRun(tx, binding.tenantId, target.id))!) };
    },
  },
});
