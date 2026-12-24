import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as C from "../src/index.js";
import { bad, badAll, chk, cmd, ID, ok, okAll } from "./helpers.js";

describe("core contracts", () => {
  it("validates actions, JSON boundaries, and idempotency keys", () => {
    bad(C.actionCommandSchema, { actionType: "", payload: undefined });
    for (const [E, code] of [
      [C.NotImplemented, "NotImplemented"], [C.IdempotencyConflict, "IdempotencyConflict"], [C.BindingMismatch, "BindingMismatch"],
      [C.TenantDenied, "TenantDenied"], [C.Conflict, "Conflict"], [C.ValidationFailed, "ValidationFailed"],
    ] as const) expect(new E("test")).toMatchObject({ code, name: code, message: "test" });
    expect(new C.Conflict("test")).toBeInstanceOf(Error);
    let nested: unknown = 0;
    for (let i = 0; i < 100; i++) nested = [nested];
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    for (const v of [{ note: "\u0000" }, { note: "\ud800" }, { note: "\udfff" }, nested, "x".repeat(300_000), cyclic]) {
      bad(C.jsonValueSchema, v);
    }
    const valid = { emoji: "😀", nested: [null, true, 1, "text"] };
    expect(C.jsonValueSchema.parse(valid)).toEqual(valid);
    chk(C.idempotencyKeySchema, ["booking-42", "republic:1", "disapproval:1"], [
      "public:page:1", "unsubscribe:2d6c", "Unsubscribe:2d6c", "sms-inbound:SM1", "sms-status:SM1:sent", "SMS-STATUS:SM1:stop",
      "email-feedback:msg_1", "EMAIL-FEEDBACK:msg_1", "approval:4f1c2a9e-0b7d-4c43-9a51-3e8f6d2b7c10",
      "APPROVAL:x", "inbox:propose:1", "Inbox:withdraw:1",
    ]);
    const reqMsg = "An idempotency key is required: send a unique value, such as a UUID, once per operation and reuse it when you retry " +
      "(the Idempotency-Key header over HTTP, idempotencyKey in a tool call).";
    for (const [v, m] of [
      [undefined, reqMsg], [7, "The idempotency key must be a string, such as a UUID."],
      ["", "The idempotency key must not be empty."], ["k".repeat(201), "The idempotency key is at most 200 characters."],
    ] as const) {
      const r = C.idempotencyKeySchema.safeParse(v);
      expect(r.success ? [] : r.error.issues.map((i) => i.message)).toEqual([m]);
    }
  });
  it("canonicalizes and deduplicates browser origins (BT-3)", () => {
    const save = (allowedOrigins: string[]) => C.saveBrowserTargetRequestSchema.safeParse({
      expectedRevision: 0, name: "Supplier", taskKind: "supplier_invoice_download", allowedOrigins,
      allowedPaths: ["/invoices"], signInPath: "/login", enabled: false,
    });
    for (const [raw, want] of [
      ["https://portal.example", "https://portal.example"], ["https://portal.example:443", "https://portal.example"],
      ["HTTPS://PORTAL.Example", "https://portal.example"], ["https://portal.example:8443", "https://portal.example:8443"],
      ["https://portal.example/", "https://portal.example"], ["http://localhost:3000", "http://localhost:3000"],
      ["http://127.0.0.1:80", "http://127.0.0.1"], ["http://[::1]:5173", "http://[::1]:5173"],
    ] as const) expect(C.browserOriginSchema.parse(raw)).toBe(want);
    badAll(C.browserOriginSchema, [
      "http://127.0.0.1.attacker.example", "http://localhost.attacker.example", "http://127.0.0.2", "http://portal.example",
      "https://portal.example.", "https://portal.example/invoices", "https://portal.example?x=1", "https://portal.example#top",
      "https://user:pass@portal.example", "https://user@portal.example", "https://*.portal.example", "https://portal.example:99999",
      "ftp://portal.example", "https://", "portal.example", " https://portal.example",
    ]);
    const okRes = save(["https://Portal.Example:443", "https://cdn.example:8443"]);
    expect(okRes.success && okRes.data.allowedOrigins).toEqual(["https://portal.example", "https://cdn.example:8443"]);
    expect([save(["https://portal.example", "https://portal.example:443"]).success,
      save(["https://portal.example", "HTTPS://PORTAL.EXAMPLE"]).success]).toEqual([false, false]);
  });
  it("validates document intake and inbound email (IE-12)", () => {
    expect(C.SERVER_IDEMPOTENCY_PREFIXES).toContain("document-intake:");
    // connections.md C-24, C-34: a caller who took such a key first could stop an erasure.
    chk(C.idempotencyKeySchema, ["order-1001"], [`redacted:${ID}`, `Redacted:${ID}`]);
    okAll(C.sourceSubjectTypeSchema, ["catalog_item", "knowledge_entry"]);
    const d = "a".repeat(64), row = { includedRowIds: [ID], diffDigest: d };
    chk(C.intakeApplyRequestSchema, [row], [{ ...row, includedRowIds: [] }, { ...row, diffDigest: "nope" }, { ...row, extra: 1 }]);
    chk(C.intakeFailRequestSchema, ["too_many_pages", "timeout", "invalid_result", "worker_error"].map((reason) => ({ reason })),
      [{ reason: "lease_lost" }]);
    chk(C.intakeDiscardPayloadSchema, [{ jobId: ID }], [{ jobId: ID, extra: true }]);
    chk(C.intakeDiscardResultSchema, [{ jobId: ID, status: "discarded" }], [{ jobId: ID, status: "applied" }]);
    const dc = (t: string) => ({ ...cmd(C.CATALOG_INTAKE_DISCARD_ACTION, t, { jobId: ID }), idempotencyKey: "k-1" });
    chk(C.intakeDiscardCommandSchema, [dc(C.DOCUMENT_INTAKE_JOB_TARGET)], [dc("booking")]);
    const msg = (subject: string | null) => ({ inboundEmailId: randomUUID(), provider: "resend", providerEmailId: "em_1",
      addressId: randomUUID(), replyRef: null, fromAddress: "pat@example.com", subject });
    chk(C.inboundEmailReceiveInputSchema, ["Ring sizing", null].map(msg),
      ["", "a\tb", "a\u0007b", "a\u0085b", "a\nb", "x".repeat(201)].map(msg));
  });
  it("validates supported and stored instants", () => {
    chk(C.supportedInstantSchema,
      ["0001-01-01T00:00:00.000Z", "2024-02-29T12:34:56.789Z", "2000-02-29T00:00:00.000Z", "9999-12-31T23:59:59.999Z"],
      ["0000-01-01T00:00:00.000Z", "0000-02-29T12:34:56.789Z", "0000-12-31T23:59:59.999Z", "2023-02-29T00:00:00.000Z",
        "1900-02-29T00:00:00.000Z", "2024-01-01T00:00:00.000+01:00", "2024-01-01T00:00:00Z",
        "2024-01-01T00:00:00.000000Z", "+010000-01-01T00:00:00.000Z"]);
    bad(C.consentEvidenceSchema, { status: "granted", source: "owner", recordedAt: "0000-01-01T00:00:00.000Z" });
    bad(C.observeSourceInputSchema.shape.observedAt, "0000-01-01T00:00:00.000Z");
    const legacy = "0000-12-31T23:59:02.000Z", id = "00000000-0000-4000-8000-000000000001";
    chk(C.storedInstantSchema, [legacy], ["2024-01-01T00:00:00Z", "2024-01-01T00:00:00.000+01:00", "not a time"]);
    ok(C.contactRecordSchema, { id, tenantId: id, displayName: null, email: "a@example.com", phone: null,
      consent: { email: { status: "granted", source: "owner", recordedAt: legacy }, sms: null }, createdAt: legacy, updatedAt: legacy });
    ok(C.sourceRecordSchema, { id, tenantId: id, subject: { type: "contact", id }, source: "website", sourceRef: null,
      observedAt: legacy, freshUntil: legacy, fresh: false, revision: 1, recordedBy: id, recordedAt: legacy, updatedAt: legacy });
  });
  it("validates GET /v1/me, sites:publish tokens (H-13..H-15, X-12), and transcription", () => {
    const me = { tenantId: ID, userId: "9a1b3c5d-7e9f-4a1b-8c2d-000000000001", memberId: "9a1b3c5d-7e9f-4a1b-8c2d-000000000003",
      role: "staff", permissions: ["calendar", "customers", "inbox.drafts"], businessName: "Tenant A", email: "staff@example.com" };
    const { businessName: _n, email: _e, ...orig } = me, { memberId: _m, ...noMem } = me;
    expect([C.meResponseSchema.parse(me), C.meResponseSchema.parse(orig)]).toEqual([me, orig]);
    bad(C.meResponseSchema, { ...me, extra: 1 });
    expect([C.meReadSchema.parse(orig), C.meReadSchema.parse({ ...me, timeZone: "UTC" })]).toEqual([orig, me]);
    expect(C.meReadSchema.parse({ ...me, permissions: ["calendar", "future.permission"] }).permissions)
      .toEqual(["calendar", "future.permission"]);
    badAll(C.meReadSchema, [noMem, { ...me, role: "admin" }]);
    const site = randomUUID(), dup = randomUUID(), sites = (n: number) => Array.from({ length: n }, randomUUID);
    const spec = { kind: "plain", title: "Halden & Rowe", sections: [{ heading: "Hours", body: "Mon to Fri" }] };
    expect(C.createAutomationTokenRequestSchema.parse({ name: "Agent", scopes: ["sites:publish"], siteIds: [site] }))
      .toEqual({ name: "Agent", scopes: ["sites:publish"], expiresInDays: 90, siteIds: [site] });
    expect(C.createAutomationTokenRequestSchema.parse({ name: "Agent", scopes: ["contacts:propose"] }))
      .toMatchObject({ expiresInDays: null, siteIds: [] });
    chk(C.createAutomationTokenRequestSchema, [{ name: "A", scopes: ["sites:publish"], siteIds: sites(C.MAX_TOKEN_SITES) }], [
      { name: "A", scopes: ["sites:publish"] }, { name: "A", scopes: ["sites:publish"], siteIds: [] },
      { name: "A", scopes: ["sites:publish"], siteIds: sites(C.MAX_TOKEN_SITES + 1) },
      { name: "A", scopes: ["sites:publish"], siteIds: [dup, dup] }, { name: "A", scopes: ["contacts:read"], siteIds: sites(1) },
      { name: "A", scopes: ["sites:publish"], siteIds: sites(1), expiresInDays: null },
    ]);
    const entry = C.AUTOMATION_SCOPE_INFO.items.find((i) => i.scope === "sites:publish")!;
    expect([entry.kind, entry.disclosure.includes("Cannot read customers")]).toEqual(["publish", true]);
    chk(C.tokenPublishSiteRequestSchema, [{ spec }, { spec, expectedCurrentReleaseId: null }], [
      ...["tenantId", "origin", "trackBase", "signup"].map((k) => ({ spec: { ...spec, [k]: "x" } })), { spec, tenantId: site },
    ]);
    chk(C.tokenPreviewSiteRequestSchema, [{ spec }], [{ spec, expectedCurrentReleaseId: null }, { spec: { ...spec, tenantId: site } }]);
    const models = { asr: "large-v3", align: "wav2vec2-en", diarize: "pyannote/speaker-diarization-community-1" };
    const seg = (s: number, speaker: string | null = "S1") => ({ startMs: s, endMs: s + 500, speaker, text: "hi" });
    const body = (segments: unknown[]) => ({ modelIds: models, language: "en", durationMs: 9000, segments });
    chk(C.transcriptBodySchema, [body([seg(0), seg(600, "S2"), seg(1200, null)])], [
      body([seg(600), seg(0)]), body(Array.from({ length: C.MAX_TRANSCRIPT_SEGMENTS + 1 }, (_, i) => seg(i))),
      { ...body([]), modelIds: { ...models, asr: "bad id!" } },
    ]);
    badAll(C.transcriptSegmentSchema, [seg(0, "S0"), seg(0, "speaker1"), { startMs: 10, endMs: 5, speaker: null, text: "x" }]);
    const up = { sourceKind: "media_upload", jobId: ID, declaredBytes: 10, rightsConfirmed: true, containsHealthData: false };
    chk(C.enqueuePayloadSchema, [up, { sourceKind: "voicemail", voicemailId: ID }], [
      { ...up, rightsConfirmed: false }, { ...up, containsHealthData: true }, { ...up, declaredBytes: 100 * 1024 * 1024 + 1 },
    ]);
    ok(C.completePayloadSchema, { jobId: ID, attempt: 1, leaseToken: ID, transcript: body([seg(0)]) });
    bad(C.failPayloadSchema, { jobId: ID, attempt: 1, leaseToken: ID, errorCode: "Bad Code" });
    ok(C.claimedJobSchema, { id: ID, tenantId: ID, sourceKind: "voicemail", attempt: 1, declaredBytes: null,
      leaseToken: ID, leaseExpiresAt: "2026-10-19T08:00:00.000Z", audioPath: `audio/${ID}/${ID}` });
    expect(new C.Refused(413, "audio_too_large")).toMatchObject({ status: 413, reason: "audio_too_large" });
    expect(C.SERVER_IDEMPOTENCY_PREFIXES).toContain("transcript:");
  });
});
