"use client";

import { Envelope, Phone } from "@phosphor-icons/react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { ReactNode } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState, ErrorNote, IncompleteNote, LoadingRows } from "@/components/ui/states";
import { isApiError, type ConsentEvidence } from "@/lib/api";
import { browserZone, useBookings, useContact, useContactEnrichment, useDeals, useDisplayZone, usePipelines } from "@/lib/queries";
import { useCan } from "@/lib/session";
import { formatDay, formatTime } from "@/lib/time";
import { formatPhone, relativeTime } from "@/lib/utils";
import { NewDealButton } from "./new-deal-dialog";
import { BackLink, LIST_CLS, META_CLS, MUTED_CLS, Notice, QueryBody, ROW_CLS, useEnv, useIntentMutation } from "./shared";

// E-14, E-17: found details never edit the customer; each waits as an approval.
const COMPANY_ROWS = [
  ["Company", "companyName"], ["Website", "companyDomain"], ["Industry", "companyIndustry"], ["Employees", "companyEmployees"],
  ["Founded", "companyFounded"], ["Location", "companyLocation"], ["LinkedIn", "companyLinkedinUrl"], ["About", "companyDescription"],
] as const;
const RUNNING = new Set(["pending", "leased", "uncertain"]);
const OUTCOME: Readonly<Record<string, string>> = {
  succeeded: "Details found. Each one waits for an owner's approval before it is added.",
  no_match: "No company details found for this address.", rejected: "The lookup was not accepted. You were not charged.",
  failed: "The lookup did not work. You were not charged.", blocked: "Company details are off for this customer.",
  insufficient_funds: "Your balance was too low for a lookup. Add funds, then try again.",
  daily_cap: "You reached today's limit on lookups.", answer_lost: "The answer was lost. You were not charged. Try again.",
  region_blocked_after_call: "This customer turned out to be in the EU or UK, so nothing was kept. You were not charged.",
  dead: "The lookup could not finish. The few cents for it stay held until it is sorted out.",
};
const isMissing = (e: unknown) => isApiError(e, "forbidden") || isApiError(e, "not_found") || isApiError(e, "validation");
const reachCls = "flex min-h-11 items-center gap-3 text-sm text-fg hover:text-accent";

const ConsentLine = ({ label, evidence }: { label: string; evidence: ConsentEvidence | null }) => (
  <div className={`flex items-start justify-between gap-3 ${ROW_CLS}`}>
    <div>
      <p className="text-sm font-medium text-fg">{label}</p>
      <p className={META_CLS}>{evidence ? `${evidence.source}, ${formatDay(evidence.recordedAt, browserZone())}` : "No record yet"}</p>
    </div>
    {!evidence ? <Badge>Not asked</Badge>
      : evidence.status === "granted" ? <Badge tone="success">Allowed</Badge> : <Badge tone="danger">Declined</Badge>}
  </div>
);

function ListCard<T>(p: {
  id: string; title: string; action?: ReactNode; emptyTitle: string; emptyBody: string;
  query: { isPending: boolean; isError: boolean; fetchStatus: string; error: unknown; refetch: () => unknown;
    data: { items: T[]; incomplete: boolean; loaded: number } | undefined };
  render: (item: T) => ReactNode;
}) {
  return (
    <Card aria-labelledby={p.id}>
      <CardHeader><CardTitle id={p.id}>{p.title}</CardTitle>{p.action}</CardHeader>
      <QueryBody query={p.query}>{(data) => data.items.length === 0
        ? <EmptyState title={p.emptyTitle}>{p.emptyBody}</EmptyState>
        : <><IncompleteNote list={data} /><ul className={LIST_CLS}>{data.items.map(p.render)}</ul></>}</QueryBody>
    </Card>
  );
}

function CompanyDetails({ contactId }: { contactId: string }) {
  const { api, keys, inv } = useEnv(), canAsk = useCan("enrich"), read = useContactEnrichment(contactId);
  const run = read.data?.requests[0]?.id ?? null;
  const ask = useIntentMutation({
    fn: (_: void, req) => api.requestEnrichment(contactId, req), intentOf: () => ({ contactId, run }),
    onSuccess: () => inv(keys.contactEnrichment(contactId), keys.wallet),
  });
  const latest = read.data?.requests[0], running = latest !== undefined && RUNNING.has(latest.status);
  return (
    <Card aria-labelledby="company-title">
      <CardHeader>
        <CardTitle id="company-title">Company details</CardTitle>
        {canAsk ? (
          <Button variant="secondary" disabled={running || ask.isPending} aria-busy={ask.isPending || running}
            onClick={() => ask.mutate()}>{running ? "Looking up" : "Look up company"}</Button>
        ) : null}
      </CardHeader>
      <QueryBody query={read} label="Loading company details">{({ profile }) => {
        const filled = profile ? COMPANY_ROWS.filter(([, k]) => profile[k] !== null && profile[k] !== undefined) : [];
        return (
          <div className="space-y-3">
            {ask.isError ? <ErrorNote error={ask.error} retry={() => ask.mutate()} /> : null}
            <p role={latest ? "status" : undefined} className={MUTED_CLS}>
              {latest ? (running ? "Looking for this company. This can take a minute." : OUTCOME[latest.status] ?? "The lookup ended.")
                : (canAsk ? "Look up the company behind this customer's email address. Each lookup costs a few cents."
                    : "No company details yet. An owner can look them up.")}
            </p>
            {profile?.doNotEnrichAt ? <Badge tone="danger">Lookups off for this customer</Badge> : null}
            {filled.length > 0 && profile ? (
              <dl className={LIST_CLS}>{filled.map(([label, k]) => (
                <div key={k} className="flex items-start justify-between gap-3 py-2 first:pt-0 last:pb-0">
                  <dt className={META_CLS}>{label}</dt>
                  <dd className="text-right text-sm break-words text-fg">{String(profile[k])}</dd>
                </div>
              ))}</dl>
            ) : null}
          </div>
        );
      }}</QueryBody>
    </Card>
  );
}

export function ContactDetail({ id }: { id: string }) {
  const existing = useSearchParams().get("existing") === "1";
  const contact = useContact(id), deals = useDeals({ contactId: id }), pipelines = usePipelines();
  const appointments = useBookings({ contactId: id }), zone = useDisplayZone();
  const stageName = (pId: string, sId: string) =>
    pipelines.data?.find((p) => p.id === pId)?.stages.find((s) => s.id === sId)?.name ?? "Stage";
  return (
    <>
      <BackLink />
      {contact.isPending ? <LoadingRows rows={4} label="Loading customer" /> : contact.isError ? (
        isMissing(contact.error) ? (
          <>
            <h1 className="mb-4 text-2xl leading-tight font-extrabold tracking-display lg:text-3xl">Customer not found</h1>
            <EmptyState title="We could not find that customer"
              action={<Link href="/customers" className="inline-flex min-h-11 items-center font-bold text-accent-ink
                underline-offset-4 hover:underline">Back to customers</Link>}>
              The link may be wrong, or this account cannot open that record.
            </EmptyState>
          </>
        ) : <ErrorNote error={contact.error} retry={() => contact.refetch()} />
      ) : (
        <>
          {existing ? (
            <Notice role="status" className="mb-4">
              <p>Already a customer. This is their existing record, so nothing was duplicated.</p>
            </Notice>
          ) : null}
          <header className="mb-6 flex items-center gap-4">
            <Avatar name={contact.data.displayName ?? contact.data.email} size="lg" />
            <div className="min-w-0">
              <h1 className="text-2xl leading-tight font-extrabold break-words tracking-display lg:text-3xl">
                {contact.data.displayName ?? "Unnamed customer"}
              </h1>
              <p className={MUTED_CLS}>Customer since {formatDay(contact.data.createdAt, browserZone())}</p>
            </div>
          </header>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
            <div className="space-y-4">
              <ListCard id="deals-title" title="Deals" action={<NewDealButton contactId={id} />} query={deals}
                emptyTitle="No deals yet" emptyBody="Deals for this customer show here." render={(d) => (
                  <li key={d.id} className={`flex items-center justify-between gap-3 ${ROW_CLS}`}>
                    <div className="min-w-0">
                      <p className="text-sm font-medium break-words text-fg">{d.title}</p>
                      <p className={META_CLS}>Updated {relativeTime(d.updatedAt).toLowerCase()}</p>
                    </div>
                    <Badge tone="accent">{stageName(d.pipelineId, d.stageId)}</Badge>
                  </li>
                )} />
              <ListCard id="appointments-title" title="Appointments" query={appointments}
                emptyTitle="No appointments yet" emptyBody="Appointments booked for this customer show here." render={(b) => (
                  <li key={b.id} className={`flex items-center justify-between gap-3 ${ROW_CLS}`}>
                    <p className="text-sm font-medium text-fg">{formatDay(b.startsAt, zone)}</p>
                    <p className="tabular text-sm text-muted">{formatTime(b.startsAt, zone)}</p>
                  </li>
                )} />
            </div>
            <div className="space-y-4">
              <CompanyDetails contactId={id} />
              <Card aria-labelledby="reach-title">
                <CardHeader><CardTitle id="reach-title">Contact</CardTitle></CardHeader>
                <ul className="space-y-1">
                  {contact.data.email ? <li><a href={`mailto:${contact.data.email}`} className={reachCls}>
                    <Envelope size={20} aria-hidden className="text-muted" />{contact.data.email}</a></li> : null}
                  {contact.data.phone ? <li><a href={`tel:${contact.data.phone}`} className={reachCls}>
                    <Phone size={20} aria-hidden className="text-muted" />{formatPhone(contact.data.phone)}</a></li> : null}
                </ul>
              </Card>
              <Card aria-labelledby="consent-title">
                <CardHeader><CardTitle id="consent-title">Marketing permission</CardTitle></CardHeader>
                <div className={LIST_CLS}>
                  <ConsentLine label="Email" evidence={contact.data.consent.email} />
                  <ConsentLine label="Text messages" evidence={contact.data.consent.sms} />
                </div>
              </Card>
            </div>
          </div>
        </>
      )}
    </>
  );
}
