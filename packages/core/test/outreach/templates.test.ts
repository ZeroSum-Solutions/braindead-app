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

describe("templates (OS-5)", () => {
  it("renders variables in a single pass including {{opener}} and Re: follow-ups", () => {
    expect(renderStep(steps, 1, values))
      .toEqual({ ok: true, subject: "Quick idea for Acme", body: "Hi Sam, I noticed Acme works in Plumbing." });
    expect(renderStep(steps, 2, values)).toEqual({ ok: true, subject: "Re: Quick idea for Acme", body: "Following up, Sam." });
    expect(renderStep(steps, 1, { firstName: "{{company}}", company: "Acme", industry: "{{first_name}}", opener: null }))
      .toEqual({ ok: true, subject: "Quick idea for Acme", body: "Hi {{company}}, I noticed Acme works in {{first_name}}." });
    expect(renderTemplate("{{first_name}}", { firstName: "{{{{", company: "c", industry: null, opener: null })).toBe("{{{{");

    const opener = "I read your note on retrofitting boilers in Leeds.";
    expect(renderStep(openerSteps, 1, { ...values, opener }))
      .toEqual({ ok: true, subject: "Quick idea for Acme", body: `Hi Sam,\n\n${opener}\n\nI help Plumbing teams.` });
    expect(renderStep(openerSteps, 2, { ...values, opener }))
      .toEqual({ ok: true, subject: "Re: Quick idea for Acme", body: "Following up, Sam." });
    expect(campaignVariables(openerSteps)).toEqual(new Set(["first_name", "company", "industry", "opener"]));

    const litOpener = "Loved {{company}} and {{opener}} and {{first_name}} {{";
    expect(renderStep(openerSteps, 1, { ...values, opener: litOpener }))
      .toEqual({ ok: true, subject: "Quick idea for Acme", body: `Hi Sam,\n\n${litOpener}\n\nI help Plumbing teams.` });
    expect(renderTemplate("{{opener}}", { ...values, opener: "$& $1 {{" })).toBe("$& $1 {{");
  });

  it("flags unknown variables, missing used values, subject line breaks, and render length limits", () => {
    const badOp = [{ subject: "s", body: "{{opener}} {{openers}}", delayBusinessDays: 0 }];
    expect(unknownVariableProblem(badOp)).toEqual({ path: "steps.0.body", code: "unknown_variable" });
    expect(renderStep(badOp, 1, { ...values, opener: "x" })).toEqual({ ok: false, reason: "unknown_variable" });
    for (const bad of ["{{ opener }}", "{{Opener}}", "{{opener}", "{{ first_name }}", "{{firstname}}",
      "{{First_Name}}", "Hi {{", "}} later", "{{unknown}}", "{{first_name}", "{{{{first_name}}"]) {
      expect(hasUnknownVariable(bad), bad).toBe(true);
    }
    for (const ok of ["{{first_name}} {{company}} {{industry}} {{opener}}", "no braces", "single { and } are fine"]) {
      expect(hasUnknownVariable(ok), ok).toBe(false);
    }
    expect(unknownVariableProblem([{ subject: "ok", body: "x" }, { body: "Dear {{name}}" }]))
      .toEqual({ path: "steps.1.body", code: "unknown_variable" });
    expect(unknownVariableProblem([{ subject: "{{who}}", body: "x" }])).toEqual({ path: "steps.0.subject", code: "unknown_variable" });

    for (const opener of [null, "", "   "]) {
      expect(renderStep(openerSteps, 1, { ...values, opener })).toEqual({ ok: false, reason: "missing_field" });
    }
    expect([missingVariables(openerSteps, values), missingVariables(steps, values)]).toEqual([["opener"], []]);
    expect(renderStep(steps, 1, { ...values, opener: "ignored" }).ok).toBe(true);
    expect(missingVariables(steps, { ...values, industry: "  " })).toEqual(["industry"]);
    expect(renderStep(steps, 1, { ...values, industry: null })).toEqual({ ok: false, reason: "missing_field" });
    expect(renderStep(steps, 1, { ...values, company: "Acme\nBcc: x@y.z" })).toEqual({ ok: false, reason: "subject_line_break" });
    expect(renderStep([{ subject: "Hi {{first_name}}", body: "b" }], 1, { ...values, industry: null }).ok).toBe(true);

    const longest = "o".repeat(300);
    expect(renderTooLong(openerSteps, { ...values, opener: longest })).toBe(false);
    expect(renderTooLong([{ subject: "s", body: "{{opener}}".repeat(61) }], { ...values, opener: longest })).toBe(true);
    expect(renderTooLong([{ subject: "{{opener}}{{opener}}", body: "b" }], { ...values, opener: longest })).toBe(true);
  });
});

describe("footer, address guard and digests (OS-4, OS-6, OS-8)", () => {
  const profile: FooterProfile = {
    displayName: "Zero Sum", legalName: "Zero Sum Solutions LLC",
    postalAddress: { line1: "100 Example Way", line2: "Suite 4", city: "Los Angeles", region: "CA", postalCode: "90001", country: "US" },
  };
  const content = { steps, window: { start: "08:00", end: "10:30" }, dailyCapPerMailbox: 20, mailboxIds: ["b", "A"] };

  it("formats addresses, appends footer once, and reports placeholder/missing problems", () => {
    expect(formatPostalAddress(profile.postalAddress!)).toBe("100 Example Way\nSuite 4\nLos Angeles, CA 90001");
    expect(formatPostalAddress({ line1: "1 Rue Example", city: "Paris", country: "FR" })).toBe("1 Rue Example\nParis\nFR");
    const footer = buildFooter(profile, "https://hub.example/u/zsu1_token");
    expect(footer).toBe(["--", "Zero Sum Solutions LLC", "100 Example Way", "Suite 4", "Los Angeles, CA 90001",
      'To stop these emails: https://hub.example/u/zsu1_token  (or reply "stop")'].join("\n"));
    expect(buildFooter({ ...profile, legalName: null }, "https://hub.example/u/t").split("\n")[1]).toBe("Zero Sum");
    const body = appendFooter("Hello\n\n", footer);
    expect(body.startsWith("Hello\n\n--\n")).toBe(true);
    expect(body.split("https://hub.example/u/zsu1_token")).toHaveLength(2);

    expect(addressProblem({ ...profile, postalAddress: null })).toBe("postal_address_missing");
    expect(addressProblem({ ...profile, postalAddress: { ...profile.postalAddress!, line1: "PLACEHOLDER: postal address" } }))
      .toBe("postal_address_placeholder");
    expect(addressProblem({ ...profile, legalName: "Name placeholder LLC" })).toBe("postal_address_placeholder");
    expect(addressProblem({ ...profile, displayName: "PlaceHolder" })).toBe("postal_address_placeholder");
    expect(addressProblem(profile)).toBeNull();
    expect(templateProblem([{ subject: "s", body: "Replace this Placeholder text" }])).toBe("template_placeholder");
    expect(templateProblem([{ subject: "placeholder", body: "x" }])).toBe("template_placeholder");
    expect(templateProblem(steps)).toBeNull();
  });

  it("hashes content and prospects canonically and notices every change", () => {
    const digest = contentDigest(content);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(contentDigest({ ...content, mailboxIds: ["a", "B"] })).toBe(digest);
    const reordered = steps.map((s) => ({
      delayBusinessDays: s.delayBusinessDays, body: s.body, subject: "subject" in s ? s.subject : undefined,
    }));
    expect(contentDigest({ ...content, steps: reordered })).toBe(digest);
    for (const changed of [
      { ...content, dailyCapPerMailbox: 19 }, { ...content, window: { start: "08:00", end: "10:31" } },
      { ...content, mailboxIds: ["a"] }, { ...content, steps: [steps[0]!, { ...steps[1]!, delayBusinessDays: 4 }] },
      { ...content, steps: [{ ...steps[0]!, body: "other" }, steps[1]!] },
    ]) expect(contentDigest(changed)).not.toBe(digest);
    const pd = prospectsDigest([{ id: "2", status: "pending" }, { id: "1", status: "active" }]);
    expect(prospectsDigest([{ id: "1", status: "active" }, { id: "2", status: "pending" }])).toBe(pd);
    expect(prospectsDigest([{ id: "1", status: "active" }, { id: "2", status: "active" }])).not.toBe(pd);
    expect(canonicalJson({ b: 1, a: [2, { d: undefined, c: null }] })).toBe('{"a":[2,{"c":null}],"b":1}');
  });
});
