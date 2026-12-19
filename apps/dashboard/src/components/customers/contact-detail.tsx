"use client";

import { Envelope, Phone } from "@phosphor-icons/react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { ReactNode } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorNote, IncompleteNote, LoadingRows } from "@/components/ui/states";
import { isApiError, type ConsentEvidence } from "@/lib/api";
import { browserZone, useBookings, useContact, useContactEnrichment, useDeals, useDisplayZone, usePipelines } from "@/lib/queries";
import { useCan } from "@/lib/session";
import { formatDay, formatTime } from "@/lib/time";
import { formatPhone, relativeTime } from "@/lib/utils";
import { NewDealButton } from "./new-deal-dialog";
import { BackLink, LIST_CLS, META_CLS, MUTED_CLS, Notice, QueryBody, ROW_CLS, TitledCard, useEnv, useIntentMutation } from "./shared";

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
const ConsentLine = ({ label, evidence }: { label: string; evidence: ConsentEvidence | null }) => (
  <div className={`flex items-start justify-between gap-3 ${ROW_CLS}`}><div><p className="text-sm font-medium text-fg">{label}</p>
    <p className={META_CLS}>
      {evidence ? `${evidence.source}, ${formatDay(evidence.recordedAt, browserZone())}` : "No record yet"}</p></div>
    {!evidence ? <Badge>Not asked</Badge>
      : evidence.status === "granted" ? <Badge tone="success">Allowed</Badge> : <Badge tone="danger">Declined</Badge>}</div>);
const ListCard = <T,>(p: {
  id: string; title: string; action?: ReactNode; emptyTitle: string; emptyBody: string;
  query: { isPending: boolean; isError: boolean; fetchStatus: string; error: unknown; refetch: () => unknown;
    data: { items: T[]; incomplete: boolean; loaded: number } | undefined };
  render: (item: T) => ReactNode;
}) => (
  <TitledCard id={p.id} title={p.title} action={p.action}>
    <QueryBody query={p.query}>{(data) => data.items.length === 0 ? <EmptyState title={p.emptyTitle}>{p.emptyBody}</EmptyState>
      : <><IncompleteNote list={data} /><ul className={LIST_CLS}>{data.items.map(p.render)}</ul></>}</QueryBody>
  </TitledCard>
);

function CompanyDetails({ contactId }: { contactId: string }) {
  const { api, keys, inv } = useEnv(), canAsk = useCan("enrich"), read = useContactEnrichment(contactId);
  const latest = read.data?.requests[0], running = latest !== undefined && RUNNING.has(latest.status);
  const ask = useIntentMutation({
    fn: (_: void, req) => api.requestEnrichment(contactId, req), intentOf: () => ({ contactId, run: latest?.id ?? null }),
    onSuccess: () => inv(keys.contactEnrichment(contactId), keys.wallet),
  });
  return (
    <TitledCard id="company-title" title="Company details" action={canAsk ? (
      <Button variant="secondary" disabled={running || ask.isPending} aria-busy={ask.isPending || running}
        onClick={() => ask.mutate()}>{running ? "Looking up" : "Look up company"}</Button>
    ) : null}>
      <QueryBody query={read} label="Loading company details">{({ profile }) => {
        const filled = profile ? COMPANY_ROWS.filter(([, k]) => profile[k] !== null && profile[k] !== undefined) : [];
        return <div className="space-y-3">{ask.isError ? <ErrorNote error={ask.error} retry={() => ask.mutate()} /> : null}
          <p role={latest ? "status" : undefined} className={MUTED_CLS}>
            {latest ? (running ? "Looking for this company. This can take a minute." : OUTCOME[latest.status] ?? "The lookup ended.")
              : canAsk ? "Look up the company behind this customer's email address. Each lookup costs a few cents."
              : "No company details yet. An owner can look them up."}</p>
          {profile?.doNotEnrichAt ? <Badge tone="danger">Lookups off for this customer</Badge> : null}
          {filled.length > 0 && profile ? <dl className={LIST_CLS}>{filled.map(([label, k]) => (
            <div key={k} className="flex items-start justify-between gap-3 py-2 first:pt-0 last:pb-0">
              <dt className={META_CLS}>{label}</dt>
              <dd className="text-right text-sm break-words text-fg">{String(profile[k])}</dd></div>))}</dl> : null}</div>;
      }}</QueryBody></TitledCard>
  );
}

export function ContactDetail({ id }: { id: string }) {
  const existing = useSearchParams().get("existing") === "1", zone = useDisplayZone();
  const contact = useContact(id), deals = useDeals({ contactId: id }), pipelines = usePipelines();
  const appointments = useBookings({ contactId: id });
  const stageName = (pId: string, sId: string) =>
    pipelines.data?.find((p) => p.id === pId)?.stages.find((s) => s.id === sId)?.name ?? "Stage";
  if (contact.isPending) return <><BackLink /><LoadingRows rows={4} label="Loading customer" /></>;
  if (contact.isError) return <><BackLink />{isMissing(contact.error) ? <>
    <h1 className="mb-4 text-2xl leading-tight font-extrabold tracking-display lg:text-3xl">Customer not found</h1>
    <EmptyState title="We could not find that customer" action={<Link href="/customers"
      className="inline-flex min-h-11 items-center font-bold text-accent-ink underline-offset-4 hover:underline">
      Back to customers</Link>}>The link may be wrong, or this account cannot open that record.</EmptyState>
  </> : <ErrorNote error={contact.error} retry={() => contact.refetch()} />}</>;
  const c = contact.data;
  const reach = [c.email && [`mailto:${c.email}`, Envelope, c.email], c.phone && [`tel:${c.phone}`, Phone, formatPhone(c.phone)]]
    .filter((r): r is [string, typeof Envelope, string] => Boolean(r));
  return (
    <><BackLink />
      {existing ? <Notice role="status" className="mb-4">
        <p>Already a customer. This is their existing record, so nothing was duplicated.</p></Notice> : null}
      <header className="mb-6 flex items-center gap-4">
        <Avatar name={c.displayName ?? c.email} size="lg" />
        <div className="min-w-0">
          <h1 className="text-2xl leading-tight font-extrabold break-words tracking-display lg:text-3xl">
            {c.displayName ?? "Unnamed customer"}</h1>
          <p className={MUTED_CLS}>Customer since {formatDay(c.createdAt, browserZone())}</p></div>
      </header>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-4">
          <ListCard id="deals-title" title="Deals" action={<NewDealButton contactId={id} />} query={deals}
            emptyTitle="No deals yet" emptyBody="Deals for this customer show here." render={(d) => (
              <li key={d.id} className={`flex items-center justify-between gap-3 ${ROW_CLS}`}>
                <div className="min-w-0"><p className="text-sm font-medium break-words text-fg">{d.title}</p>
                  <p className={META_CLS}>Updated {relativeTime(d.updatedAt).toLowerCase()}</p></div>
                <Badge tone="accent">{stageName(d.pipelineId, d.stageId)}</Badge></li>)} />
          <ListCard id="appointments-title" title="Appointments" query={appointments}
            emptyTitle="No appointments yet" emptyBody="Appointments booked for this customer show here." render={(b) => (
              <li key={b.id} className={`flex items-center justify-between gap-3 ${ROW_CLS}`}>
                <p className="text-sm font-medium text-fg">{formatDay(b.startsAt, zone)}</p>
                <p className="tabular text-sm text-muted">{formatTime(b.startsAt, zone)}</p></li>)} />
        </div>
        <div className="space-y-4">
          <CompanyDetails contactId={id} />
          <TitledCard id="reach-title" title="Contact">
            <ul className="space-y-1">{reach.map(([href, Icon, text]) => (
              <li key={href}><a href={href} className="flex min-h-11 items-center gap-3 text-sm text-fg hover:text-accent">
                <Icon size={20} aria-hidden className="text-muted" />{text}</a></li>))}</ul>
          </TitledCard>
          <TitledCard id="consent-title" title="Marketing permission"><div className={LIST_CLS}>
            <ConsentLine label="Email" evidence={c.consent.email} /><ConsentLine label="Text messages" evidence={c.consent.sms} />
          </div></TitledCard></div></div></>
  );
}
