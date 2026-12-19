// Outreach cron runner (outreach-sequencer.md OS-13).
import { createOutreachWorker, type GmailPort, type OutreachReport, type OutreachRunCounts, type OutreachWorkerConfig } from "@zs/core";
import type { ScopedDatabase } from "@zs/db";
import type { Pool } from "pg";
import { serviceOf } from "../delivery/worker-kit.js";

export interface OutreachRunSummary { readonly counts: OutreachRunCounts }
export interface OutreachRunner { run(): Promise<OutreachRunSummary> }

export function createOutreachRunner(deps: {
  readonly servicePool: Pool;
  readonly db: ScopedDatabase;
  readonly gmail: GmailPort;
  readonly oauth: {
    refreshAccessToken(
      refreshToken: string, options?: { readonly signal?: AbortSignal },
    ): Promise<{ accessToken: string; expiresInSeconds: number }>;
    revoke(token: string, options?: { readonly signal?: AbortSignal }): Promise<void>;
  };
  readonly clock: { now(): Date };
  readonly generateId: () => string;
  readonly config: OutreachWorkerConfig;
  readonly report?: (event: OutreachReport) => void;
}): OutreachRunner {
  const worker = createOutreachWorker({
    service: serviceOf(deps.servicePool), db: deps.db, gmail: deps.gmail, oauth: deps.oauth,
    clock: deps.clock, generateId: deps.generateId, config: deps.config,
    ...(deps.report ? { report: deps.report } : {}),
  });
  return { run: async () => ({ counts: await worker.runOnce() }) };
}
