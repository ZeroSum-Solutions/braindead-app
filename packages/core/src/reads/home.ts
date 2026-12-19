// M3c Home results (inbox-home.md H-3, H-4). Runs inside ScopedDatabase.tenant (RLS).
import type { HomeResults, LeadOrigin, ResultsQuery, RevenueSource } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { all } from "../crm/rows.js";
import { weekRanges } from "../home/week.js";

type Week = "this" | "last";
interface Tally { thisWeek: number; lastWeek: number }
const zero = (): Tally => ({ thisWeek: 0, lastWeek: 0 });
const add = (t: Tally, w: Week, n: number) => { if (w === "this") t.thisWeek += n; else t.lastWeek += n; };
const safeCount = (text: string) => {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Total is outside the safe integer range");
  return value;
};
const byThisWeek = <T extends Tally & { source?: string; currency?: string }>(a: T, b: T) =>
  b.thisWeek - a.thisWeek || b.lastWeek - a.lastWeek || String(a.source ?? a.currency).localeCompare(String(b.source ?? b.currency));
const week = (c: string) => `CASE WHEN ${c} >= $2 AND ${c} < $3 THEN 'this' WHEN ${c} >= $4 AND ${c} < $5 THEN 'last' END`;
const inRanges = (c: string) => `((${c} >= $2 AND ${c} < $3) OR (${c} >= $4 AND ${c} < $5))`;
const toList = <S extends string>(map: Map<S, Tally>) => [...map].map(([source, t]) => ({ source, ...t }));
const isoRange = (r: { from: number; to: number }) =>
  ({ from: new Date(r.from).toISOString(), to: new Date(r.to).toISOString() });

async function tallySources<S extends string>(tx: Transaction, sql: string, params: unknown[], sources: readonly S[]) {
  const total = zero(), bySource = new Map<S, Tally>(sources.map((s) => [s, zero()]));
  for (const r of await all<{ week: Week; source: S; n: string }>(tx, sql, params)) {
    const n = safeCount(r.n); add(total, r.week, n); add(bySource.get(r.source)!, r.week, n);
  }
  return { ...total, bySource: toList(bySource) };
}

export async function homeResults(tx: Transaction, tenantId: string, query: ResultsQuery, now: number): Promise<HomeResults> {
  const { thisWeek, lastWeek } = weekRanges(now, query.zone, query.weekStart);
  const params = [tenantId, new Date(thisWeek.from), new Date(thisWeek.to), new Date(lastWeek.from), new Date(lastWeek.to)];
  const leads = await tallySources<LeadOrigin>(tx,
    `SELECT ${week("c.created_at")} AS week,
            CASE WHEN EXISTS (SELECT 1 FROM intake_items i WHERE i.tenant_id = c.tenant_id AND i.contact_id = c.id
              AND i.status = 'new_contact') THEN 'website' ELSE 'manual' END AS source, count(*)::text AS n
       FROM crm_contacts c WHERE c.tenant_id=$1 AND ${inRanges("c.created_at")} GROUP BY 1, 2`, params, ["website", "manual"]);
  const bookings = await tallySources<"website" | "owner">(tx,
    `SELECT ${week("created_at")} AS week, source, count(*)::text AS n
       FROM bookings WHERE tenant_id=$1 AND ${inRanges("created_at")} GROUP BY 1, 2`, params, ["website", "owner"]);
  const wonDeals = zero(), revenue = new Map<string, Tally & { bySource: Map<RevenueSource, Tally> }>();
  for (const r of await all<{ week: Week; currency: string | null; source: RevenueSource; n: string; total: string | null }>(tx,
    `SELECT ${week("won_at")} AS week, currency, coalesce(lead_source, 'unset') AS source,
            count(*)::text AS n, sum(value_minor)::text AS total
       FROM crm_deals WHERE tenant_id=$1 AND won_at IS NOT NULL AND ${inRanges("won_at")} GROUP BY 1, 2, 3`, params)) {
    add(wonDeals, r.week, safeCount(r.n));
    if (r.currency === null || r.total === null) continue;
    const entry = revenue.get(r.currency) ?? { ...zero(), bySource: new Map<RevenueSource, Tally>() };
    const src = entry.bySource.get(r.source) ?? zero(), amount = safeCount(r.total);
    add(entry, r.week, amount); add(src, r.week, amount);
    entry.bySource.set(r.source, src); revenue.set(r.currency, entry);
  }
  for (const e of revenue.values())
    if (!Number.isSafeInteger(e.thisWeek) || !Number.isSafeInteger(e.lastWeek))
      throw new RangeError("Total is outside the safe integer range");
  return {
    zone: query.zone, weekStart: query.weekStart, thisWeek: isoRange(thisWeek), lastWeek: isoRange(lastWeek),
    leads, bookings, wonDeals,
    revenue: [...revenue].map(([currency, e]) => ({
      currency, thisWeek: e.thisWeek, lastWeek: e.lastWeek, bySource: toList(e.bySource).sort(byThisWeek),
    })).sort(byThisWeek),
  };
}
