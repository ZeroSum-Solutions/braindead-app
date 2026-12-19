"use client";

import { useState } from "react";
import type { CatalogFields, IntakeJob, IntakeJobDetail, IntakeRow } from "@zs/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState, ErrorNote } from "@/components/ui/states";
import { plural } from "@/lib/plural";
import { useDisplayZone, useIntakeJob, useIntakeJobs } from "@/lib/queries";
import { MANAGE_CATALOG, useCan } from "@/lib/session";
import { cn, currencyDigits, formatMoney } from "@/lib/utils";
import {
  ExpandButton, FLEX_WRAP, LIST_CLS, META_CLS, QueryBody, ROW_CLS, toggleSet, useEnv, useIntentMutation, when,
} from "../customers/shared";

export const INTAKE_STATUS: Record<IntakeJob["status"], { label: string; tone: "neutral" | "info" | "success" | "danger" | "warn" }> = {
  queued: { label: "Waiting to be read", tone: "neutral" }, claimed: { label: "Being read", tone: "info" },
  review: { label: "Ready to review", tone: "warn" }, applied: { label: "Added to the catalog", tone: "success" },
  discarded: { label: "Discarded", tone: "neutral" }, failed: { label: "Could not read", tone: "danger" },
};
export const FAILURE_TEXT: Record<NonNullable<IntakeJob["failureReason"]>, string> = {
  too_many_pages: "The file has more than 50 pages. Split it and upload the parts.",
  timeout: "Reading the file took too long. Try a smaller file.",
  invalid_result: "The file could not be read into rows. Try a clean export of the price list.",
  worker_error: "The reader stopped before it finished. Upload the file again.",
};
const ROW_OP: Record<IntakeRow["diffOp"], { label: string; tone: "success" | "info" | "neutral" | "danger" }> = {
  insert: { label: "New", tone: "success" }, update: { label: "Changed", tone: "info" },
  unchanged: { label: "Same as now", tone: "neutral" }, invalid: { label: "Skipped", tone: "danger" },
};
const INVALID_TEXT: Record<NonNullable<IntakeRow["invalidReason"]>, string> = {
  missing_key: "No item number", missing_title: "No name", bad_price: "The price is not a number",
  bad_currency: "Unknown currency", duplicate_key: "The item number is repeated", field_too_long: "A value is too long",
};
const FIELD_TITLE: Record<string, string> = {
  title: "Name", description: "Description", priceMinor: "Price", currency: "Currency", attributes: "Details", active: "Availability",
};
const FIELD_ORDER = ["title", "description", "priceMinor", "currency", "attributes", "active"] as const;
const isEditable = (r: IntakeRow) => r.diffOp === "insert" || r.diffOp === "update";

export function countsLine(job: Pick<IntakeJob, "counts">): string {
  const { insert, update, unchanged, invalid } = job.counts;
  const parts = [insert && `${insert} new`, update && `${update} changed`, unchanged && `${unchanged} the same`,
    invalid && `${invalid} skipped`].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "No rows";
}
function price(f: Pick<CatalogFields, "priceMinor" | "currency">): string {
  const d = currencyDigits(f.currency);
  try { return formatMoney(f.priceMinor / 10 ** d, f.currency, d); }
  catch { return `${(f.priceMinor / 10 ** d).toFixed(d)} ${f.currency}`; }
}
const showField = (f: CatalogFields, n: string) => n === "title" ? f.title
  : n === "description" ? (f.description.trim() || "none")
  : n === "priceMinor" ? price(f)
  : n === "currency" ? f.currency
  : n === "active" ? (f.active ? "available" : "hidden")
  : n === "attributes" ? (Object.entries(f.attributes).map(([k, v]) => `${k}: ${v}`).join(", ") || "none") : "";

/** DL-13: changed items compare current vs proposed; new items list everything added. */
export function valueLines(row: Pick<IntakeRow, "diffOp" | "proposed" | "current" | "changedFields">): string[] {
  const { proposed, current } = row;
  if (!proposed) return [];
  if (row.diffOp === "update" && current) {
    return FIELD_ORDER.filter((n) => row.changedFields.includes(n))
      .map((n) => `${FIELD_TITLE[n]}: now ${showField(current, n)}, list says ${showField(proposed, n)}`);
  }
  return FIELD_ORDER.filter((n) => n !== "currency" && !(n === "description" && proposed.description.trim() === "")
    && !(n === "attributes" && Object.keys(proposed.attributes).length === 0))
    .map((n) => `${FIELD_TITLE[n]}: ${showField(proposed, n)}`);
}

export function IntakeCard() {
  const canManage = useCan(MANAGE_CATALOG), jobs = useIntakeJobs(canManage);
  const zone = useDisplayZone(), [open, setOpen] = useState<string | null>(null);
  if (!canManage) return null;
  return (
    <Card aria-labelledby="intake-title">
      <CardHeader><div>
        <CardTitle id="intake-title">Price lists</CardTitle>
        <CardDescription>PDF price lists read into rows. Nothing is added to your catalog until you approve it.</CardDescription>
      </div></CardHeader>
      <QueryBody query={jobs} label="Loading price lists">{(data) => data.length === 0 ? (
        <EmptyState title="No price lists yet">An uploaded PDF shows here once it has been read.</EmptyState>
      ) : (
        <ul className={LIST_CLS} aria-label="Price lists">{data.map((job) => {
          const state = INTAKE_STATUS[job.status], isOpen = open === job.id;
          return (
            <li key={job.id} className={ROW_CLS} data-job={job.id} data-status={job.status}>
              <div className={FLEX_WRAP}>
                <Badge tone={state.tone}>{state.label}</Badge>
                <span className="min-w-0 break-words text-sm font-medium text-fg">{job.filename}</span>
              </div>
              <p className="mt-1 text-sm text-fg-2">
                {job.status === "failed" && job.failureReason ? FAILURE_TEXT[job.failureReason] : countsLine(job)}
              </p>
              <p className={META_CLS}>Uploaded {when(job.createdAt, zone)}</p>
              {job.status === "review" || job.status === "applied" ? (
                <ExpandButton open={isOpen} controls={isOpen ? `intake-${job.id}` : undefined}
                  onToggle={() => setOpen(isOpen ? null : job.id)}>
                  {isOpen ? "Hide rows" : job.status === "review" ? "Review rows" : "Show rows"}
                  <span className="sr-only"> of {job.filename}</span>
                </ExpandButton>
              ) : null}
              {isOpen ? <IntakeReview id={job.id} /> : null}
            </li>
          );
        })}</ul>
      )}</QueryBody>
    </Card>
  );
}

function IntakeReview({ id }: { id: string }) {
  const job = useIntakeJob(id);
  return (
    <div id={`intake-${id}`} className="mt-2">
      <QueryBody query={job} rows={3} label="Loading rows">
        {(data) => <ReviewBody key={data.diffDigest ?? data.id} detail={data} />}
      </QueryBody>
    </div>
  );
}

export function ReviewBody({ detail }: { detail: IntakeJobDetail }) {
  const { api, keys, toast, inv } = useEnv();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(
    () => new Set(detail.rows.filter((r) => r.included && isEditable(r)).map((r) => r.id)),
  );
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const reviewing = detail.status === "review", refresh = () => inv(keys.docIntakeAll);
  const included = detail.rows.filter((r) => chosen.has(r.id)).map((r) => r.id).sort();

  const propose = useIntentMutation({
    fn: (rowIds: string[], req) => api.proposeIntakeApply(detail.id, { includedRowIds: rowIds, diffDigest: detail.diffDigest! }, req),
    onSuccess: (r) => setApprovalId(r.approvalId), onError: () => { void refresh(); },
  });
  const approve = useIntentMutation({
    fn: (target: string, req) => api.approveIntakeApply(target, req), onSettled: refresh,
    onSuccess: () => { setApprovalId(null); toast("Added to your catalog.", "success"); },
  });
  const discard = useIntentMutation({
    fn: (_: void, req) => api.discardIntakeJob(detail.id, req), intentOf: () => "discard", onSettled: refresh,
    onSuccess: () => toast("Price list discarded.", "info"),
  });
  const failure = [propose, approve, discard].find((s) => s.isError)?.error ?? null;
  const busy = propose.isPending || approve.isPending || discard.isPending;

  return (
    <div className="space-y-3">
      <ul className="space-y-2" aria-label={`Rows of ${detail.filename}`}>{detail.rows.map((row) => {
        const op = ROW_OP[row.diffOp], selectable = reviewing && isEditable(row);
        const target = row.proposed ?? row.current, name = target ? `${target.sku}, ${target.title}` : `Row ${row.rowIndex}`;
        return (
          <li key={row.id} data-row={row.id} data-op={row.diffOp}
            className={cn("rounded-md bg-surface p-3 shadow-card", !selectable && "opacity-90")}>
            <div className={FLEX_WRAP}>
              {selectable ? (
                <label className="inline-flex min-h-11 items-center gap-2 text-sm font-medium text-fg">
                  <input type="checkbox" className="size-5" checked={chosen.has(row.id)} disabled={busy}
                    onChange={() => { setApprovalId(null); setChosen((c) => toggleSet(c, row.id)); }} />
                  <span>{name}</span>
                </label>
              ) : <span className="text-sm font-medium text-fg">{name}</span>}
              <Badge tone={op.tone}>{op.label}</Badge>
              {row.invalidReason ? <span className="text-sm text-danger">{INVALID_TEXT[row.invalidReason]}</span> : null}
            </div>
            {row.proposed ? (
              <ul className="mt-1 space-y-0.5 text-sm text-fg-2" data-testid="row-values">
                {valueLines(row).map((line) => <li key={line} className="break-words">{line}</li>)}
              </ul>
            ) : null}
            <p className={`mt-1 ${META_CLS}`} data-testid="row-source">
              Page {row.pageNo}, box {row.bbox[0]}, {row.bbox[1]} to {row.bbox[2]}, {row.bbox[3]}:
              {" "}<q className="break-words">{row.sourceSnippet.trim()}</q>
            </p>
          </li>
        );
      })}</ul>
      {failure ? <ErrorNote error={failure} /> : null}
      {reviewing ? (
        <div className={FLEX_WRAP}>
          {approvalId === null
            ? <Button disabled={included.length === 0 || busy} aria-busy={propose.isPending} onClick={() => propose.run(included)}>
                Ask to add {plural(included.length, "row", "rows")}
              </Button>
            : <Button disabled={busy} aria-busy={approve.isPending} onClick={() => approve.run(approvalId)}>
                Approve and add {plural(included.length, "row", "rows")}
              </Button>}
          <Button variant="danger-outline" disabled={busy} onClick={() => discard.run()}>Discard this list</Button>
        </div>
      ) : null}
    </div>
  );
}
