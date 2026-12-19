// Deal value and lead source (inbox-home.md H-1, H-2). Outside crmHandlers (C-23).
import {
  setDealDetailsCommandSchema, setDealDetailsOutputSchema,
  type DealSummary, type SetDealDetailsCommand, type SetDealDetailsOutput,
} from "@zs/contracts";
import type { ActionHandler } from "../actions/dispatch.js";
import {
  actionHandler, clockInstant, dealColumns, dealRecord, dispatchWith,
  ownedTarget, updateDealCas, type DealRow,
} from "../crm/rows.js";

export const SET_DEAL_DETAILS_ACTION = "crm.deal.set-details";
export interface DealSummaryRow extends DealRow {
  value_minor: string | null; currency: string | null; lead_source: DealSummary["leadSource"]; won_at: Date | null;
}
export const dealSummaryColumns = `${dealColumns},value_minor::text AS value_minor,currency,lead_source,won_at`;
export const dealSummary = (row: DealSummaryRow): DealSummary => {
  const amount = row.value_minor === null ? null : Number(row.value_minor);
  return {
    ...dealRecord(row), leadSource: row.lead_source, wonAt: row.won_at?.toISOString() ?? null,
    value: amount === null || row.currency === null ? null : { amountMinor: amount, currency: row.currency },
  };
};

export const setDealDetailsHandler = actionHandler(ownedTarget("crm_deals", "deal"), setDealDetailsCommandSchema,
  async ({ tx, binding, now, payload: input }) => ({
    result: dealSummary(await updateDealCas<DealSummaryRow>(tx, binding.tenantId, input.dealId,
      "value_minor=$4, currency=$5, lead_source=$6, updated_at=$7", " AND revision=$3", dealSummaryColumns,
      [input.expectedRevision, input.value?.amountMinor ?? null, input.value?.currency ?? null, input.leadSource, clockInstant(now)])),
  }));
export const dealDetailsHandlers: Readonly<Record<string, ActionHandler>> = Object.freeze({
  [SET_DEAL_DETAILS_ACTION]: setDealDetailsHandler,
});
export const setDealDetails =
  dispatchWith<SetDealDetailsCommand, SetDealDetailsOutput>(setDealDetailsCommandSchema, setDealDetailsOutputSchema);
