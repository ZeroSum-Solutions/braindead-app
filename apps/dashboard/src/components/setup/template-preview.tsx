import type { ReactNode, Ref } from "react";
import type { IndustryTemplatePreview } from "@zs/contracts";
import { FactList } from "@/components/account/shared";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { KIND_COPY } from "@/lib/agents";
import { CONNECTION_LABELS, durationLabel, hoursLines, messageTimingLine } from "@/lib/setup";

export const SENDING_OFF = "Sending stays off until you approve the wording.";
export const connectionsLine = (t: IndustryTemplatePreview) => t.recommendedConnections.map((id) => CONNECTION_LABELS[id]).join(", ") || "None";
export const hoursNodes = (weekly: IndustryTemplatePreview["resource"]["weekly"]) =>
  hoursLines(weekly).map((l) => <span key={l} className="block">{l}</span>);
export const PreviewCard = ({ id, title, children }: { id: string; title: string; children: ReactNode }) => (
  <Card aria-labelledby={id}><CardHeader className="mb-2"><CardTitle id={id}>{title}</CardTitle></CardHeader>{children}</Card>
);

/** Everything one apply adds. The confirm step of `general` passes its own heading, hours label and first card. */
export function TemplatePreview({ template: t, headingRef, title = t.label, lead = t.summary, hoursLabel = "Opening hours", businessName, first }: {
  template: IndustryTemplatePreview; headingRef?: Ref<HTMLHeadingElement>;
  title?: string; lead?: string; hoursLabel?: string; businessName?: string; first?: ReactNode;
}) {
  const { resource: r, bookingPage: p } = t;
  const hourRows: [string, ReactNode][] = [
    [hoursLabel, hoursNodes(r.weekly)],
    ["Length", `${durationLabel(r.slotLengthMinutes)}, starting every ${durationLabel(r.slotStepMinutes)}`],
    ...(r.bufferBeforeMinutes > 0 ? [["Kept free before", durationLabel(r.bufferBeforeMinutes)] as [string, ReactNode]] : []),
    ...(r.bufferAfterMinutes > 0 ? [["Kept free after", durationLabel(r.bufferAfterMinutes)] as [string, ReactNode]] : []),
    ["Booking window", `At least ${durationLabel(r.minimumNoticeMinutes)} ahead, up to ${durationLabel(r.bookingHorizonMinutes)} ahead`],
  ];
  const msgRows: [string, ReactNode][] = [
    ...t.messages.map((m): [string, ReactNode] => [
      KIND_COPY[m.agentKind].title,
      <>{m.subject ? <span className="block break-words">
        {businessName ? m.subject.replaceAll("{business_name}", () => businessName) : m.subject}</span> : null}<span className="block text-meta">{messageTimingLine(m)}</span></>,
    ]),
    ["Recommended connections", connectionsLine(t)],
  ];
  const factCards: [string, string, [string, ReactNode][], string | undefined, string | undefined][] = [
    ["preview-resource-title", `Appointments: ${r.name}`, hourRows, "preview-hours", undefined],
    ["preview-page-title", `Booking page: ${p.title}`,
      [["Description", p.description], ["Shown to customers", p.disclosureText]], undefined,
      "The page starts off line. You take it live from Setup."],
    ["preview-messages-title", "Messages", msgRows, undefined, SENDING_OFF],
  ];
  return (
    <>
      <header className="mb-6 lg:mb-8">
        <h1 ref={headingRef} tabIndex={-1} className="text-2xl leading-tight font-extrabold tracking-display outline-none lg:text-3xl">
          {title}
        </h1>
        <p className="mt-2 text-body text-muted">{lead}</p>
      </header>
      <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-2 lg:gap-4">
        {first}
        <PreviewCard id="preview-pipeline-title" title={`Pipeline: ${t.pipeline.name}`}>
          <ol className="divide-y divide-border-soft" data-testid="preview-stages">
            {t.pipeline.stages.map((s) => (
              <li key={s.name} className="flex items-center justify-between gap-3 py-2 text-sm text-fg-2 first:pt-0 last:pb-0">
                {s.name}{s.outcome === "won" ? <Badge tone="success">Won</Badge> : s.outcome === "lost" ? <Badge>Lost</Badge> : null}
              </li>
            ))}
          </ol>
        </PreviewCard>
        {factCards.map(([id, title, rows, testId, foot]) => (
          <PreviewCard key={id} id={id} title={title}>
            <FactList {...(testId ? { testId } : {})} rows={rows} className="divide-y divide-border-soft" />
            {foot ? <p className="mt-3 text-xs text-meta">{foot}</p> : null}
          </PreviewCard>
        ))}
      </div>
    </>
  );
}
