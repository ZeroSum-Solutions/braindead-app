// PL-26/PL-27: feature facts from runtime sources (agentKindStatus, standing approvals, voice_numbers, heartbeats).
import {
  PLAN_FEATURE_KINDS, planFeatureBlock, planFeatureRunners, planFeatureSwitch, planModelCapMicros,
  type PlanFeatureBlock, type PlanFeatureKind, type PlanFeatureSwitch, type PlanLimits, type PlanRunner, type TemplatedKind,
} from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { agentKindStatus } from "../agents/controls.js";
import { smsSenderNumber } from "../delivery/sms-status.js";
import { currentRevision, usableStandingApproval } from "../templates/store.js";
import { has, one } from "./shared.js";

export interface PlanFeatureFacts {
  readonly running: boolean; readonly blockedBy: PlanFeatureBlock | null;
  readonly approved: boolean; readonly equipped: boolean;
  readonly budget?: { readonly spentMicros: number; readonly ownCapMicros: number };
}
export interface PlanFeatureDeploy { readonly voiceWebhook: boolean }
const AGENT_FEATURES = [
  "inquiry_followup", "appointment_reminder", "review_request",
] as const satisfies readonly ("inquiry_followup" | TemplatedKind)[];

export async function freshRunners(tx: Transaction, now: Date): Promise<ReadonlySet<PlanRunner>> {
  const rows = (await tx.query<{ runner: PlanRunner; beat_at: Date; fresh_for_seconds: number }>(
    "SELECT runner, beat_at, fresh_for_seconds FROM runner_heartbeats")).rows;
  return new Set(rows.filter((r) => now.getTime() - r.beat_at.getTime() <= r.fresh_for_seconds * 1000).map((r) => r.runner));
}

export async function planFeatureFacts(
  tx: Transaction, tenantId: string, now: Date, deploy: PlanFeatureDeploy,
): Promise<Record<PlanFeatureKind, PlanFeatureFacts>> {
  const runners = await freshRunners(tx, now);
  const live = (k: PlanFeatureKind, ch: "email" | "sms" | null) => planFeatureRunners(k, ch).every((r) => runners.has(r));
  const facts = {} as Record<PlanFeatureKind, PlanFeatureFacts>;
  for (const kind of AGENT_FEATURES) {
    const status = await agentKindStatus(tx, tenantId, kind, now);
    const blockedBy = planFeatureBlock(status.blockedBy);
    if (kind === "inquiry_followup") {
      const budget = status.blockedBy === "cost_cap"
        ? { spentMicros: status.costSpentMicros, ownCapMicros: status.settings.maxCostMicrosPerDay } : undefined;
      facts[kind] = { running: live(kind, null), blockedBy, approved: true, equipped: true, ...(budget ? { budget } : {}) };
      continue;
    }
    const rev = await currentRevision(tx, tenantId, kind);
    const approved = rev !== null && (await usableStandingApproval(tx, tenantId, rev, now)) !== null;
    const equipped = !(rev !== null && approved && (
      (rev.channel === "sms" && (await smsSenderNumber(tx, tenantId)) === null)
      || (rev.variables.includes("booking_link") && !(await has(
        tx, "SELECT 1 FROM booking_pages WHERE tenant_id=$1 AND published LIMIT 1", [tenantId])))
      || (rev.variables.includes("review_link") && !(status.settings.config as { reviewUrl?: unknown }).reviewUrl)));
    facts[kind] = { running: live(kind, rev?.channel ?? null), blockedBy, approved, equipped };
  }
  const voice = await one<{ textback_enabled: boolean }>(tx, "SELECT textback_enabled FROM voice_numbers WHERE tenant_id=$1", [tenantId]);
  facts.missed_call_textback = {
    running: deploy.voiceWebhook && live("missed_call_textback", null),
    blockedBy: voice?.textback_enabled ? null : "disabled", approved: true, equipped: (await smsSenderNumber(tx, tenantId)) !== null,
  };
  return facts;
}

export const planFeatureSwitches = (
  facts: Readonly<Record<PlanFeatureKind, PlanFeatureFacts>>, readOnly: boolean, offer?: PlanLimits,
): Record<PlanFeatureKind, PlanFeatureSwitch> => Object.fromEntries(PLAN_FEATURE_KINDS.map((kind) => {
  const { budget, ...fact } = facts[kind];
  const room = offer && budget && budget.spentMicros < Math.min(budget.ownCapMicros, planModelCapMicros(offer));
  return [kind, planFeatureSwitch({ readOnly, ...fact, ...(room ? { blockedBy: null } : {}) })];
})) as Record<PlanFeatureKind, PlanFeatureSwitch>;
