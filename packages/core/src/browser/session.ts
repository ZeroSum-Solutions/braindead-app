// Owner's browser task API (BT-3, BT-9, BT-12): writes via dispatcher, reads under RLS.
import {
  NotFound, browserRunOutputSchema, browserStatusOutputSchema, browserTargetOutputSchema,
  idempotencyKeySchema, killBrowserRequestSchema, requestBrowserRunRequestSchema, resumeBrowserRequestSchema,
  saveBrowserTargetRequestSchema, updateBrowserSettingsRequestSchema, uuidSchema,
  type BrowserStatus, type Permission,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import type { ZodType } from "zod";
import { agentCommand } from "../agents/shared.js";
import { readClock } from "../booking/slots.js";
import { toJson } from "../edge/dispatch-util.js";
import { derivedId } from "../edge/ids.js";
import { directDispatch, memberAuthorize, parseInput, type EdgeDependencies, type Principal } from "../edge/session.js";
import { requireMember } from "../members/access.js";
import type { BrowserConfig } from "./config.js";
import {
  BROWSER_KILL_ACTION, BROWSER_RESUME_ACTION, BROWSER_RUN_REQUEST_ACTION,
  BROWSER_SETTINGS_ACTION, BROWSER_TARGET_SAVE_ACTION,
} from "./handlers.js";
import { browserStatus, getArtifactKey, getBrowserRunDetail, listBrowserRuns } from "./rows.js";
import type { BrowserArtifactStore } from "./profile.js";

export interface BrowserSessionOptions { readonly config: BrowserConfig; readonly artifacts: BrowserArtifactStore }

export function createBrowserSession(deps: EdgeDependencies, principal: Principal, options: BrowserSessionOptions) {
  const tenantId = uuidSchema.parse(principal.tenantId);
  const actorId = uuidSchema.parse(principal.actorId);
  const run = directDispatch(deps, tenantId, actorId, memberAuthorize(tenantId, actorId), { browser: options.config });
  const read = <T>(permission: Permission, work: (tx: Transaction) => Promise<T>) =>
    deps.db.tenant(tenantId, async (tx) => { await requireMember(tx, tenantId, actorId, permission); return work(tx); });
  const send = async <O>(
    action: string, reqSchema: ZodType, outSchema: ZodType<O>, body: unknown, rawKey: unknown,
    type: "browser_settings" | "browser_target" | "browser_run",
    targetId: (req: Record<string, unknown>, key: string) => string = () => tenantId,
  ): Promise<O> => {
    const req = parseInput(reqSchema, body);
    const key = parseInput(idempotencyKeySchema, rawKey, "Idempotency-Key");
    return parseInput(outSchema, await run(agentCommand(tenantId, action, key, type,
      targetId(req as Record<string, unknown>, key), toJson(req) as Record<string, unknown>)), "result");
  };
  const cfg = <O>(action: string, s: ZodType, out: ZodType<O>, type: "browser_settings" | "browser_target" | "browser_run",
    targetId?: (req: Record<string, unknown>, key: string) => string) => (body: unknown, key: unknown) =>
    send(action, s, out, body, key, type, targetId);

  return {
    getStatus: (): Promise<BrowserStatus> => read("inbox.drafts", (tx) => browserStatus(tx, tenantId, new Date(readClock(deps.clock)), options.config.stepModelReserveMicros)),
    updateSettings: cfg(BROWSER_SETTINGS_ACTION, updateBrowserSettingsRequestSchema, browserStatusOutputSchema, "browser_settings"),
    kill: cfg(BROWSER_KILL_ACTION, killBrowserRequestSchema, browserStatusOutputSchema, "browser_settings"),
    resume: cfg(BROWSER_RESUME_ACTION, resumeBrowserRequestSchema, browserStatusOutputSchema, "browser_settings"),
    saveTarget: cfg(BROWSER_TARGET_SAVE_ACTION, saveBrowserTargetRequestSchema, browserTargetOutputSchema, "browser_target",
      (req, k) => (req.targetId as string | undefined) ?? derivedId(tenantId, k, "browser_target")),
    requestRun: cfg(BROWSER_RUN_REQUEST_ACTION, requestBrowserRunRequestSchema, browserRunOutputSchema, "browser_run",
      (_req, k) => derivedId(tenantId, k, "browser_run")),
    listRuns: () => read("agents", async (tx) => ({ items: await listBrowserRuns(tx, tenantId) })),
    getRun: (runId: unknown) => read("agents", async (tx) => {
      const found = await getBrowserRunDetail(tx, tenantId, parseInput(uuidSchema, runId, "run ID"));
      if (!found) throw new NotFound();
      return found;
    }),
    async getArtifact(runId: unknown, artifactId: unknown) {
      const found = await read("agents", (tx) =>
        getArtifactKey(tx, tenantId, parseInput(uuidSchema, runId, "run ID"), parseInput(uuidSchema, artifactId, "artifact ID")));
      const object = found ? await options.artifacts.get(found.key) : null;
      if (!found || !object) throw new NotFound();
      return { name: found.name, kind: found.kind, bytes: object.bytes, contentType: object.contentType };
    },
  };
}
export type BrowserSession = ReturnType<typeof createBrowserSession>;
