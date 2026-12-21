import { describe, expect, it } from "vitest";
import {
  addressProblem, appendFooter, buildFooter, campaignVariables, canonicalJson, contentDigest, formatPostalAddress,
  hasUnknownVariable, missingVariables, prospectsDigest, renderStep, renderTemplate, renderTooLong,
  templateProblem, unknownVariableProblem, type FooterProfile,
} from "../../src/outreach/templates.js";

const steps = [
  { subject: "Quick idea for {{company}}", body: "Hi {{first_name}}, I noticed {{company}} works in {{industry}}.", delayBusinessDays: 0 },
  { body: "Following up, {{first_name}}.", delayBusinessDays: 3 },
];
const values = { firstName: "Sam", company: "Acme", industry: "Plumbing", opener: null };
const openerSteps = [
  { subject: "Quick idea for {{company}}", body: "Hi {{first_name}},\n\n{{opener}}\n\nI help {{industry}} teams.", delayBusinessDays: 0 },
  { body: "Following up, {{first_name}}.", delayBusinessDays: 3 },
];

describe("templates, footer, address guard and digests (OS-4..OS-6, OS-8)", () => {
  it("renders variables in a single pass, flags unknown/missing/line-break/length problems", () => {
    const opener = "I read your note on retrofitting boilers in Leeds.";
    const litOpener = "Loved {{company}} and {{opener}} and {{first_name}} {{";
    expect([
      renderStep(steps, 1, values), renderStep(steps, 2, values),
      renderStep(steps, 1, { firstName: "{{company}}", company: "Acme", industry: "{{first_name}}", opener: null }),
      renderTemplate("{{first_name}}", { firstName: "{{{{", company: "c", industry: null, opener: null }),
      renderStep(openerSteps, 1, { ...values, opener }), renderStep(openerSteps, 2, { ...values, opener }),
      campaignVariables(openerSteps), renderStep(openerSteps, 1, { ...values, opener: litOpener }),
      renderTemplate("{{opener}}", { ...values, opener: "$& $1 {{" }),
    ]).toEqual([
      { ok: true, subject: "Quick idea for Acme", body: "Hi Sam, I noticed Acme works in Plumbing." },
      { ok: true, subject: "Re: Quick idea for Acme", body: "Following up, Sam." },
      { ok: true, subject: "Quick idea for Acme", body: "Hi {{company}}, I noticed Acme works in {{first_name}}." }, "{{{{",
      { ok: true, subject: "Quick idea for Acme", body: `Hi Sam,\n\n${opener}\n\nI help Plumbing teams.` },
      { ok: true, subject: "Re: Quick idea for Acme", body: "Following up, Sam." },
      new Set(["first_name", "company", "industry", "opener"]),
      { ok: true, subject: "Quick idea for Acme", body: `Hi Sam,\n\n${litOpener}\n\nI help Plumbing teams.` }, "$& $1 {{",
    ]);

    const badOp = [{ subject: "s", body: "{{opener}} {{openers}}", delayBusinessDays: 0 }];
    expect([unknownVariableProblem(badOp), renderStep(badOp, 1, { ...values, opener: "x" }),
      unknownVariableProblem([{ subject: "ok", body: "x" }, { body: "Dear {{name}}" }]),
      unknownVariableProblem([{ subject: "{{who}}", body: "x" }])]).toEqual([
      { path: "steps.0.body", code: "unknown_variable" }, { ok: false, reason: "unknown_variable" },
      { path: "steps.1.body", code: "unknown_variable" }, { path: "steps.0.subject", code: "unknown_variable" },
    ]);
    for (const bad of ["{{ opener }}", "{{Opener}}", "{{opener}", "{{ first_name }}", "{{firstname}}",
      "{{First_Name}}", "Hi {{", "}} later", "{{unknown}}", "{{first_name}", "{{{{first_name}}"])
      expect(hasUnknownVariable(bad), bad).toBe(true);
    for (const ok of ["{{first_name}} {{company}} {{industry}} {{opener}}", "no braces", "single { and } are fine"])
      expect(hasUnknownVariable(ok), ok).toBe(false);
    for (const op of [null, "", "   "])
      expect(renderStep(openerSteps, 1, { ...values, opener: op })).toEqual({ ok: false, reason: "missing_field" });
    const longest = "o".repeat(300);
    expect([
      missingVariables(openerSteps, values), missingVariables(steps, values), renderStep(steps, 1, { ...values, opener: "ignored" }).ok,
      missingVariables(steps, { ...values, industry: "  " }), renderStep(steps, 1, { ...values, industry: null }),
      renderStep(steps, 1, { ...values, company: "Acme\nBcc: x@y.z" }),
      renderStep([{ subject: "Hi {{first_name}}", body: "b" }], 1, { ...values, industry: null }).ok,
      renderTooLong(openerSteps, { ...values, opener: longest }),
      renderTooLong([{ subject: "s", body: "{{opener}}".repeat(61) }], { ...values, opener: longest }),
      renderTooLong([{ subject: "{{opener}}{{opener}}", body: "b" }], { ...values, opener: longest }),
    ]).toEqual([["opener"], [], true, ["industry"], { ok: false, reason: "missing_field" },
      { ok: false, reason: "subject_line_break" }, true, false, true, true]);
  });

  it("formats addresses, appends footer once, reports placeholder/missing problems, and hashes canonically", () => {
    const profile: FooterProfile = {
      displayName: "Zero Sum", legalName: "Zero Sum Solutions LLC",
      postalAddress: { line1: "100 Example Way", line2: "Suite 4", city: "Los Angeles", region: "CA", postalCode: "90001", country: "US" },
    };
    const footer = buildFooter(profile, "https://hub.example/u/zsu1_token"), body = appendFooter("Hello\n\n", footer);
    expect([
      formatPostalAddress(profile.postalAddress!), formatPostalAddress({ line1: "1 Rue Example", city: "Paris", country: "FR" }), footer,
      buildFooter({ ...profile, legalName: null }, "https://hub.example/u/t").split("\n")[1],
      body.startsWith("Hello\n\n--\n"), body.split("https://hub.example/u/zsu1_token").length,
      addressProblem({ ...profile, postalAddress: null }),
      addressProblem({ ...profile, postalAddress: { ...profile.postalAddress!, line1: "PLACEHOLDER: postal address" } }),
      addressProblem({ ...profile, legalName: "Name placeholder LLC" }), addressProblem({ ...profile, displayName: "PlaceHolder" }),
      addressProblem(profile), templateProblem([{ subject: "s", body: "Replace this Placeholder text" }]),
      templateProblem([{ subject: "placeholder", body: "x" }]), templateProblem(steps),
    ]).toEqual([
      "100 Example Way\nSuite 4\nLos Angeles, CA 90001", "1 Rue Example\nParis\nFR",
      ["--", "Zero Sum Solutions LLC", "100 Example Way", "Suite 4", "Los Angeles, CA 90001",
        'To stop these emails: https://hub.example/u/zsu1_token  (or reply "stop")'].join("\n"),
      "Zero Sum", true, 2, "postal_address_missing", "postal_address_placeholder", "postal_address_placeholder",
      "postal_address_placeholder", null, "template_placeholder", "template_placeholder", null,
    ]);

    const content = { steps, window: { start: "08:00", end: "10:30" }, dailyCapPerMailbox: 20, mailboxIds: ["b", "A"] };
    const digest = contentDigest(content);
    const reordered = steps.map((s) => ({
      delayBusinessDays: s.delayBusinessDays, body: s.body, subject: "subject" in s ? s.subject : undefined,
    }));
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect([contentDigest({ ...content, mailboxIds: ["a", "B"] }), contentDigest({ ...content, steps: reordered })])
      .toEqual([digest, digest]);
    for (const changed of [
      { ...content, dailyCapPerMailbox: 19 }, { ...content, window: { start: "08:00", end: "10:31" } },
      { ...content, mailboxIds: ["a"] }, { ...content, steps: [steps[0]!, { ...steps[1]!, delayBusinessDays: 4 }] },
      { ...content, steps: [{ ...steps[0]!, body: "other" }, steps[1]!] },
    ]) expect(contentDigest(changed)).not.toBe(digest);
    const pd = prospectsDigest([{ id: "2", status: "pending" }, { id: "1", status: "active" }]);
    expect([prospectsDigest([{ id: "1", status: "active" }, { id: "2", status: "pending" }]),
      prospectsDigest([{ id: "1", status: "active" }, { id: "2", status: "active" }]) !== pd,
      canonicalJson({ b: 1, a: [2, { d: undefined, c: null }] })]).toEqual([pd, true, '{"a":[2,{"c":null}],"b":1}']);
  });
});
