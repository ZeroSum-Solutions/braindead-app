// Builds the scheduled follow-up runner with runtime (RLS) and service pools plus heartbeats (G-13, PL-26).
import {
  createBookingLinkProvider, createFakeFollowUpModel, createFollowUpAgent, createFollowUpModel,
  createTemplatedAgents, modelForLane, VENDOR_MODEL_PRICES, type FetchLike, type FollowUpModel,
} from "@zs/core";
import type { Pool } from "pg";
import { serviceOf, withDualPools } from "../delivery/worker-kit.js";
import { createRunnerHeartbeats, followUpHeartbeatSeconds, serviceOnPool, withHeartbeats } from "../runner-heartbeat.js";
import type { FollowUpRunnerEnv } from "./config.js";
import { createScheduledFollowUps, type ScheduledFollowUps } from "./runner.js";

export function followUpModelFor(env: Pick<FollowUpRunnerEnv, "personalData">, fetch: FetchLike): FollowUpModel {
  const choice = env.personalData;
  if (choice.provider === "fake") return createFakeFollowUpModel();
  return createFollowUpModel(modelForLane("personal_data", { provider: "cerebras", apiKey: choice.apiKey, model: choice.model, fetch }));
}

export async function startFollowUpRunner(
  env: FollowUpRunnerEnv,
  deps: { readonly clock: { now(): Date }; readonly generateId: () => string; readonly fetch?: FetchLike },
): Promise<{ runner: ScheduledFollowUps; servicePool: Pool; close(): Promise<void> }> {
  if (env.templated !== null) {
    if (!env.templated.bookingKeySecret)
      throw new Error("Invalid environment: PUBLIC_BOOKING_KEY_SECRET is required with AGENT_TEMPLATED=on");
    if (!env.templated.publicBaseUrl)
      throw new Error("Invalid environment: PUBLIC_BASE_URL is required with AGENT_TEMPLATED=on");
  }
  return withDualPools(env, { runtimeApp: "zs-followup", serviceApp: "zs-followup-service", label: "Follow-up" }, ({ servicePool, db }) => {
    const agent = createFollowUpAgent({ db, clock: deps.clock, generateId: deps.generateId }, {
      model: followUpModelFor(env, deps.fetch ?? ((url, init) => fetch(url, init))),
      maxCandidatesPerRun: env.maxCandidatesPerRun, modelPrices: VENDOR_MODEL_PRICES,
      modelTimeoutMs: env.modelTimeoutMs, killPollMs: 1_000,
      report: (event) => console.warn("Follow-up agent", event),
    });
    const templated = env.templated === null ? undefined : createTemplatedAgents(
      { db, clock: deps.clock, generateId: deps.generateId },
      {
        maxCandidatesPerRun: env.templated.maxCandidatesPerRun,
        bookingLink: createBookingLinkProvider({ secret: env.templated.bookingKeySecret, publicBaseUrl: env.templated.publicBaseUrl }),
        report: (event) => console.warn("Templated agent", event),
      },
    );
    const runner = createScheduledFollowUps({
      service: serviceOf(servicePool), agent, ...(templated ? { templated } : {}),
      clock: deps.clock, slotMinutes: env.slotMinutes, budgetMs: env.budgetMs,
      stallAfterMs: env.stallAfterMs, perTenantMs: env.maxCandidatesPerRun * env.modelTimeoutMs,
      report: (event) => console.error("Follow-up tenant run failed", event),
    });
    const window = followUpHeartbeatSeconds(env.slotMinutes, env.intervalMs);
    return {
      runner: withHeartbeats(runner, {
        job: "followup",
        heartbeats: createRunnerHeartbeats({ service: serviceOnPool(servicePool), clock: deps.clock }),
        beats: [
          { runner: "followup", freshForSeconds: window },
          ...(env.templated !== null ? [{ runner: "templated" as const, freshForSeconds: window }] : []),
        ],
      }),
    };
  });
}
