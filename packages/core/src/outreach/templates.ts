// OS-4..OS-8: pure outreach template rendering, footer guard and approval digests.
import { createHash } from "node:crypto";
import { OUTREACH_VARIABLES, type OutreachVariable } from "@zs/contracts";

export interface TemplateStep { readonly subject?: string | null | undefined; readonly body: string; }
export interface TemplateValues {
  readonly firstName: string; readonly company: string; readonly industry: string | null; readonly opener: string | null;
}
export interface StepProblem { readonly path: string; readonly code: "unknown_variable"; }
export type RenderedStep =
  | { readonly ok: true; readonly subject: string; readonly body: string }
  | { readonly ok: false; readonly reason: "missing_field" | "subject_line_break" | "unknown_variable" };
export interface PostalAddress {
  readonly line1: string; readonly line2?: string | undefined; readonly city: string;
  readonly region?: string | undefined; readonly postalCode?: string | undefined; readonly country: string;
}
export interface FooterProfile {
  readonly displayName: string; readonly legalName: string | null; readonly postalAddress: PostalAddress | null;
}
export type AddressProblem = "postal_address_missing" | "postal_address_placeholder";
export interface CampaignContent {
  readonly steps: ReadonlyArray<{
    readonly subject?: string | null | undefined; readonly body: string; readonly delayBusinessDays: number;
  }>;
  readonly window: { readonly start: string; readonly end: string };
  readonly dailyCapPerMailbox: number; readonly mailboxIds: readonly string[];
}

export const [RENDER_MAX_SUBJECT, RENDER_MAX_BODY] = [300, 18_000];
const VARIABLE = /\{\{(first_name|company|industry|opener)\}\}/g;
const PLACEHOLDER = /placeholder/i;
const VALUE_OF: Record<OutreachVariable, (v: TemplateValues) => string> = {
  first_name: (v) => v.firstName, company: (v) => v.company, industry: (v) => v.industry ?? "", opener: (v) => v.opener ?? "",
};
const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

export const hasUnknownVariable = (text: string): boolean => {
  const rest = text.replace(VARIABLE, "");
  return rest.includes("{{") || rest.includes("}}");
};
export const variablesUsed = (text: string): Set<OutreachVariable> =>
  new Set([...text.matchAll(VARIABLE)].map((m) => m[1] as OutreachVariable));
export const unknownVariableProblem = (steps: readonly TemplateStep[]): StepProblem | null => {
  for (const [i, s] of steps.entries()) {
    if (s.subject != null && hasUnknownVariable(s.subject)) return { path: `steps.${i}.subject`, code: "unknown_variable" };
    if (hasUnknownVariable(s.body)) return { path: `steps.${i}.body`, code: "unknown_variable" };
  }
  return null;
};
export const campaignVariables = (steps: readonly TemplateStep[]): Set<OutreachVariable> =>
  new Set(steps.flatMap((s) => [...variablesUsed(s.subject ?? ""), ...variablesUsed(s.body)]));
export const missingVariables = (steps: readonly TemplateStep[], values: TemplateValues): OutreachVariable[] => {
  const used = campaignVariables(steps);
  return OUTREACH_VARIABLES.filter((n) => used.has(n) && VALUE_OF[n](values).trim() === "");
};
/** Single-pass replacement so prospect values containing `{{` stay literal text. */
export const renderTemplate = (tpl: string, values: TemplateValues): string =>
  tpl.replace(VARIABLE, (_m, n: OutreachVariable) => VALUE_OF[n](values));

export function renderStep(steps: readonly TemplateStep[], stepNumber: number, values: TemplateValues): RenderedStep {
  const [step, first] = [steps[stepNumber - 1], steps[0]];
  if (!step || !first || first.subject == null || unknownVariableProblem(steps) !== null)
    return { ok: false, reason: "unknown_variable" };
  if (missingVariables([first, step], values).length > 0) return { ok: false, reason: "missing_field" };
  const base = renderTemplate(first.subject, values);
  if (/[\r\n\0]/.test(base)) return { ok: false, reason: "subject_line_break" };
  return { ok: true, subject: stepNumber === 1 ? base : `Re: ${base}`, body: renderTemplate(step.body, values) };
}
export const renderTooLong = (steps: readonly TemplateStep[], values: TemplateValues): boolean =>
  steps.some((_, i) => {
    const r = renderStep(steps, i + 1, values);
    return r.ok && (r.subject.length > RENDER_MAX_SUBJECT || r.body.length > RENDER_MAX_BODY);
  });

export const formatPostalAddress = (a: PostalAddress): string => [
  a.line1, ...(a.line2 ? [a.line2] : []),
  `${a.city}${a.region ? `, ${a.region}` : ""}${a.postalCode ? ` ${a.postalCode}` : ""}`,
  ...(a.country !== "US" ? [a.country] : []),
].join("\n");
export const addressProblem = (p: FooterProfile): AddressProblem | null => {
  const a = p.postalAddress;
  if (!a) return "postal_address_missing";
  const fields = [p.displayName, p.legalName ?? "", a.line1, a.line2 ?? "", a.city, a.region ?? "", a.postalCode ?? "", a.country];
  return fields.some((f) => PLACEHOLDER.test(f)) ? "postal_address_placeholder" : null;
};
export const templateProblem = (steps: readonly TemplateStep[]): "template_placeholder" | null =>
  steps.some((s) => PLACEHOLDER.test(s.subject ?? "") || PLACEHOLDER.test(s.body)) ? "template_placeholder" : null;
export const buildFooter = (p: FooterProfile, unsubscribeUrl: string): string => {
  if (!p.postalAddress) throw new Error("A footer needs a postal address");
  return ["--", p.legalName ?? p.displayName, formatPostalAddress(p.postalAddress),
    `To stop these emails: ${unsubscribeUrl}  (or reply "stop")`].join("\n");
};
export const appendFooter = (body: string, footer: string): string => `${body.trimEnd()}\n\n${footer}\n`;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).filter((k) => rec[k] !== undefined).sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}
export const contentDigest = (c: CampaignContent): string => sha256Hex(canonicalJson({
  steps: c.steps.map((s) => ({ subject: s.subject ?? null, body: s.body, delayBusinessDays: s.delayBusinessDays })),
  window: { start: c.window.start, end: c.window.end },
  dailyCapPerMailbox: c.dailyCapPerMailbox, mailboxIds: c.mailboxIds.map((id) => id.toLowerCase()).sort(),
}));
export const prospectsDigest = (prospects: ReadonlyArray<{ readonly id: string; readonly status: string }>): string =>
  sha256Hex(prospects.map((p) => `${p.id.toLowerCase()}:${p.status}`).sort().join("\n"));
