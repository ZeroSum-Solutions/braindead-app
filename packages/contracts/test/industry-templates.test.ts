import { describe, expect, it } from "vitest";
import * as C from "../src/index.js";
import { badAll, chk, ok, paths } from "./helpers.js";

// IT-1, IT-2
const day = (weekday: number, s: number, e: number) => ({ weekday, windows: [{ startMinute: s * 60, endMinute: e * 60 }] });
const wk = (s: number, e: number) => [1, 2, 3, 4, 5].map((d) => day(d, s, e));
const sat = (s: number, e: number) => day(6, s, e);
const STUDIO = "In person at our studio. We confirm the details by email.", BOTH = ["appointment_reminder", "review_request"];
const exp = {
  jewelry: ["Custom & bridal", ["Inquiry", "Consultation", "Design approved", "Deposit paid", "In production", "Delivered", "Lost"],
    "Consultation", 45, [...wk(9, 17), sat(10, 16)], 15, 720, "Book a consultation", STUDIO, BOTH, ["shopify", "google_calendar"]],
  crafts: ["Commissions", ["Inquiry", "Quote sent", "Deposit paid", "In the studio", "Delivered", "Lost"],
    "Studio visit", 30, [...wk(9, 17), sat(10, 16)], 15, 720, "Visit the studio", STUDIO, BOTH, ["shopify", "google_calendar"]],
  agency: ["Client pipeline", ["Lead", "Discovery call", "Proposal sent", "Negotiation", "Won", "Lost"],
    "Discovery call", 30, wk(9, 17), 0, 720, "Book a discovery call",
    "A video call. We confirm the details by email.", ["appointment_reminder"], ["google_calendar"]],
  fitness: ["New clients", ["Lead", "Intro booked", "Intro done", "Offer made", "Signed up", "Lost"],
    "Free intro session", 30, [...wk(6, 20), sat(8, 14)], 15, 120, "Book a free intro",
    "At the gym. Wear training clothes. We confirm the details by email.", BOTH, ["google_calendar"]],
  general: ["Customers", ["New inquiry", "In conversation", "Offer made", "Won", "Lost"],
    "Appointment", 30, wk(9, 17), 0, 720, "Book an appointment",
    "We confirm the details by email.", ["appointment_reminder"], ["google_calendar"]],
} as const;

describe("IT-1, IT-2 industry template catalog", () => {
  it("freezes the five ids, matches specs, rejects invalid shapes, previews, and checks apply key", () => {
    const ids = ["jewelry", "crafts", "agency", "fitness", "general"];
    expect([Object.keys(C.INDUSTRY_TEMPLATES), C.INDUSTRY_TEMPLATE_IDS,
      Object.isFrozen(C.INDUSTRY_TEMPLATES), Object.isFrozen(C.INDUSTRY_TEMPLATES.jewelry.pipeline.stages[0])])
      .toEqual([ids, ids, true, true]);
    for (const id of C.INDUSTRY_TEMPLATE_IDS) {
      const t = C.INDUSTRY_TEMPLATES[id];
      const [pipe, stages, res, slot, weekly, bufAfter, notice, page, desc, agents, conns] = exp[id];
      expect(C.industryTemplateSchema.parse(t)).toEqual(t);
      expect([t.id, t.version, t.pipeline.name, t.pipeline.stages.map((s) => s.name),
        t.pipeline.stages.map((s) => s.outcome).slice(-2)]).toEqual([id, 1, pipe, stages, ["won", "lost"]]);
      expect(t.resource).toEqual({ name: res, weekly, slotLengthMinutes: slot, slotStepMinutes: 15,
        bufferBeforeMinutes: 0, bufferAfterMinutes: bufAfter, minimumNoticeMinutes: notice, bookingHorizonMinutes: 86_400 });
      expect([t.bookingPage.title, t.bookingPage.description, t.bookingPage.disclosureText.length > 0]).toEqual([page, desc, true]);
      const hasRev = t.messages.some((m) => m.agentKind === "review_request");
      expect(/afterwards|how it went/i.test(t.bookingPage.disclosureText), id).toBe(hasRev);
      expect([t.recommendedAgents, t.recommendedConnections, t.messages.map((m) => m.agentKind)]).toEqual([agents, conns, agents]);
      for (const m of t.messages) {
        expect([m.channel, m.timingHours]).toEqual(["email", 24]);
        expect(C.parseTemplateDraft(m.agentKind, { channel: m.channel, subject: m.subject, body: m.body, timingHours: m.timingHours })
          .variables).toContain("business_name");
        expect(C.renderTemplate(m.subject!, { business_name: "Acme" })).toContain("Acme");
      }
      expect(t.pipeline.stages[C.firstOpenStageIndex(t)]!.name).toBe(stages[0]);
    }
    const mut = (fn: (t: C.IndustryTemplate) => void) => {
      const c = structuredClone(C.INDUSTRY_TEMPLATES.agency) as C.IndustryTemplate;
      return (fn(c), c);
    };
    ok(C.industryTemplateSchema, mut(() => undefined));
    badAll(C.industryTemplateSchema, [
      mut((t) => { t.pipeline.stages = t.pipeline.stages.slice(-2); }),
      mut((t) => { t.pipeline.stages = [...t.pipeline.stages].reverse(); }),
      mut((t) => { t.pipeline.stages[0] = { name: "Extra win", outcome: "won" }; }),
      mut((t) => { t.resource.slotLengthMinutes = 0; }),
      mut((t) => { t.resource.weekly = [...t.resource.weekly, t.resource.weekly[0]!]; }),
      mut((t) => { t.messages[0]!.subject = null; }), mut((t) => { t.messages[0]!.body = "Hi {nobody}"; }),
      mut((t) => { t.messages[0]!.timingHours = 500; }),
      mut((t) => { t.recommendedAgents = ["appointment_reminder", "review_request"]; }),
      mut((t) => { (t.recommendedConnections as string[]) = ["stripe"]; }),
    ]);
    const fitness = C.setupReadSchema.parse({ applied: null, timeZone: null,
      templates: C.INDUSTRY_TEMPLATE_IDS.map((id) => C.industryTemplatePreview(C.INDUSTRY_TEMPLATES[id])) }).templates[3]!;
    expect([fitness.resource.weekly.at(-1), fitness.messages.map((m) => [m.agentKind, m.timing, m.timingHours]),
      fitness.bookingPage.disclosureText]).toEqual([sat(8, 14),
      [["appointment_reminder", "before", 24], ["review_request", "after", 24]], C.INDUSTRY_TEMPLATES.fitness.bookingPage.disclosureText]);
    expect([C.SERVER_IDEMPOTENCY_PREFIXES.includes("template:"), C.templateApplyKey("agency")]).toEqual([true, "template:agency"]);
    badAll(C.idempotencyKeySchema, ["template:agency", "Template:jewelry"]);
    chk(C.applyTemplatePayloadSchema, [{ templateId: "agency", timeZone: "America/Los_Angeles" }],
      [{ templateId: "bakery", timeZone: "UTC" }, { templateId: "agency", timeZone: "Mars/Olympus" }]);
  });
});

describe("IT-12 confirmed facts", () => {
  const [open, NINE] = [(from: string, to: string) => ({ open: from, close: to }), { open: "09:00", close: "17:00" }];
  const closed = { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null };
  const facts = (patch: object = {}) => ({ expectedRevision: 1, displayName: "Halden & Rowe", description: "We tune pianos.",
    services: ["Tuning", "Repairs"], hours: { ...closed, mon: NINE }, ...patch });
  const req = (patch: object = {}, templateId = "general") => ({ templateId, timeZone: "UTC", facts: facts(patch) });
  const bothAt = (v: unknown, path: string[]) => {
    for (const s of [C.applyTemplateRequestSchema, C.applyTemplatePayloadSchema]) expect(paths(s, v), JSON.stringify(v)).toEqual(path);
  };

  it("requires every fact for general, refuses them elsewhere, and names the field at fault", () => {
    bothAt(req(), []);
    bothAt({ templateId: "general", timeZone: "UTC" }, ["facts"]);
    for (const id of C.INDUSTRY_TEMPLATE_IDS.slice(0, 4)) {
      bothAt(req({}, id), ["facts"]); bothAt({ templateId: id, timeZone: "UTC" }, []);
    }
    expect(paths(C.applyTemplateRequestSchema, req({}, "bakery"))).toEqual([]); // The API answers 404.
    for (const [patch, path] of [[{ expectedRevision: 0 }, "expectedRevision"], [{ displayName: " " }, "displayName"],
      [{ description: null }, "description"], [{ services: [] }, "services"], [{ services: ["Tuning", "tuning"] }, "services"],
      [{ hours: null }, "hours"], [{ hours: closed }, "hours"], [{ hours: { ...closed, tue: open("09:00", "09:29") } }, "hours.tue"],
      [{ hours: { ...closed, sun: open("09:01", "09:44") } }, "hours.sun"], [{ tone: "Warm." }, ""],
      [{ hours: { ...closed, tue: open("18:00", "09:00") } }, "hours.tue.close"],
      [{ hours: { ...closed, tue: open("0900", "17:00") } }, "hours.tue.open"]] as const)
      bothAt(req(patch), [path ? `facts.${path}` : "facts"]);
    for (const times of [open("09:00", "09:30"), open("09:01", "09:45"), open("23:30", "24:00"), open("00:00", "24:00")])
      bothAt(req({ hours: { ...closed, sun: times } }), []);
  });

  it("copies the opening hours to the bookable week", () => {
    const hours = { ...closed, mon: NINE, sat: open("09:05", "12:30"), sun: open("18:00", "24:00") };
    const weekly = C.weeklyFromHours(hours), [min] = [(h: number, m = 0) => h * 60 + m];
    expect(weekly).toEqual([[1, min(9), min(17)], [6, min(9, 5), min(12, 30)], [7, min(18), 1440]]
      .map(([weekday, startMinute, endMinute]) => ({ weekday, windows: [{ startMinute, endMinute }] })));
    ok(C.industryTemplateSchema.shape.resource, { ...C.INDUSTRY_TEMPLATES.general.resource, weekly });
  });

  it("compares facts by value, without the revision", () => {
    const base = req(), week = base.facts.hours;
    const same = (patch: object, timeZone = "UTC") =>
      C.sameSetupFacts(base, C.applyTemplateRequestSchema.parse({ ...req(patch), timeZone }));
    expect([same({}), same({ expectedRevision: 9 }), same({ displayName: " Halden & Rowe " }),
      same({ hours: Object.fromEntries(Object.entries(week).reverse().map(([d, v]) => [d, v && { close: v.close, open: v.open }])) })])
      .toEqual([true, true, true, true]);
    for (const patch of [{ displayName: "Halden" }, { description: "We tune." }, { services: ["Repairs", "Tuning"] },
      { services: ["Tuning"] }, { hours: { ...week, tue: NINE } }, { hours: { ...week, mon: open("09:00", "17:30") } },
      { hours: { ...week, mon: open("10:00", "17:00") } }])
      expect(same(patch), JSON.stringify(patch)).toBe(false);
    expect(same({}, "Europe/London")).toBe(false);
    // The stored payload is as it was sent, so both sides are trimmed.
    const spaced = { timeZone: " UTC ", facts: { ...base.facts, displayName: " Halden & Rowe ", description: "We tune pianos.\n",
      services: [" Tuning", "Repairs "] } };
    expect([C.sameSetupFacts(base, spaced), C.sameSetupFacts(spaced, base),
      ...[C.applyTemplateRequestSchema, C.applyTemplatePayloadSchema].map((schema) => schema.parse({ ...spaced, templateId: "general" }))])
      .toEqual([true, true, base, base]);
    // Facts stored under another limit are still compared; something that holds no facts never matches.
    const short = { ...base, facts: { ...base.facts, hours: { ...week, mon: open("09:00", "09:10") } } };
    expect([C.sameSetupFacts(short, structuredClone(short)), C.sameSetupFacts(base, short), C.sameSetupFacts(base, null),
      C.sameSetupFacts(base, { templateId: "general", timeZone: "UTC" })]).toEqual([true, false, false, false]);
  });
});
