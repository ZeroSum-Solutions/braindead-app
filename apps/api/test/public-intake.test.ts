import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bookingPageSchema, intakeItemOutputSchema, intakeItemPageSchema, publicBookingReplySchema, publicPageSchema } from "@zs/contracts";
import { signBookingKey, verifyBookingKey } from "@zs/core";
import { createScopedDatabase } from "@zs/db";
import { createPostgresRateLimiter, type RateLimiter } from "../src/app.js";
import {
  call, clock, createApiHarness, KEY_SECRET, NOW, PREVIOUS_KEY_SECRET, provisionPage,
  PUBLIC_BASE_URL, signedInMember, type ApiHarness, type TenantSetup,
} from "./helpers.js";
import { freshPublishedPage, generousIntake, makeAddressPicker, slotAt, svcCount, svcRows, visitorBody } from "./manage-shared.js";
let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness({ publicIntake: generousIntake() }); });
afterAll(async () => h.close());
const nextIp = makeAddressPicker("203.0.113");
const freshPage = (t: TenantSetup, opts?: { disclosureVersion?: string }) => freshPublishedPage(h, t, opts);
const pubGet = (p: string, hdrs: Record<string, string> = {}) => call(h.app, "GET", `/public/v1/pages/${p}`, { headers: hdrs });
const book = (key: string, body: unknown, k: string = randomUUID(), from = nextIp()) =>
  call(h.app, "POST", `/public/v1/pages/${key}/requests`, { body, key: k, headers: { "X-Real-IP": from } });
const bk = (p: { key: string; resourceId: string }, o?: Record<string, unknown>, k?: string) =>
  book(p.key, visitorBody(p.resourceId, o), k);
const ownGet = (p: string, who: { token: string } = h.a) => call(h.app, "GET", p, { token: who.token });
const ownPost = (p: string, body: unknown, who: { token: string } = h.a, key = randomUUID()) =>
  call(h.app, "POST", p, { token: who.token, key, body });
const rows = <T>(sql: string, p: unknown[]) => svcRows<T>(h, sql, p);
const count = (sql: string, p: unknown[]) => svcCount(h, sql, p);
const svcQ = (sql: string, p?: unknown[]) => h.fixture.service((tx) => tx.query(sql, p));
const expect409 = (r: unknown, reason: string) => expect(r).toMatchObject({ status: 409, body: { error: { details: { reason } } } });
const tenantCounts = async (tId: string) => Object.fromEntries(await Promise.all(([
  ["contacts", "crm_contacts"], ["consent", "crm_contact_consent"], ["intake", "intake_items"],
  ["intakeConsent", "intake_item_consent"], ["bookings", "bookings"], ["actions", "actions"], ["outbox", "outbox"],
] as const).map(async ([k, t]) => [k, await count(`SELECT count(*) AS n FROM ${t} WHERE tenant_id=$1`, [tId])])));
const ownerContact = async (t: TenantSetup, body: Record<string, unknown>) => {
  const r = await ownPost("/v1/crm/contacts", body, t); expect(r.status).toBeLessThan(300);
  return r.body.result.contact as { id: string; displayName: string; updatedAt: string; consent: unknown };
};
const withTrigger = async (tables: string | string[], bodySql: string, run: () => Promise<void>) => {
  const n = `zs_fail_${randomUUID().replaceAll("-", "")}`, list = Array.isArray(tables) ? tables : [tables];
  await h.database.pool.query(`CREATE FUNCTION ${n}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${bodySql} RETURN NEW; END $$; `
    + list.map((t) => `CREATE TRIGGER ${n} BEFORE INSERT ON ${t} FOR EACH ROW EXECUTE FUNCTION ${n}();`).join(" "));
  try { await run(); } finally {
    await h.database.pool.query(list.map((t) => `DROP TRIGGER ${n} ON ${t};`).join(" ") + ` DROP FUNCTION ${n}();`);
  }
};
const bookingsOf = async (resId: string) => bookingPageSchema.parse((await ownGet(`/v1/booking/bookings?resourceId=${resId}`)).body).items;
const intakeList = async (q: string, who: { token: string } = h.a) =>
  intakeItemPageSchema.parse((await ownGet(`/v1/intake/items?${q}`, who)).body);

describe("public reads, forged refs, identity, consent and victim protection (B-3, P-2..P-8)", () => {
  it("shows published pages/slots, refuses year 0000/forged/foreign/extra fields, and accepts previous key", async () => {
    const page = await freshPage(h.a), r = await pubGet(page.key), body = publicPageSchema.parse(r.body);
    expect([r.status, r.headers.get("cache-control"), body.resources.map((x) => x.id), JSON.stringify(body).includes(h.a.tenantId)])
      .toEqual([200, "no-store", [page.resourceId], false]);
    expect(body).toMatchObject({ businessName: "Tenant A", title: "Book a fitting", disclosure: { version: "v1" } });
    const free = await pubGet(`${page.key}/slots?resourceId=${page.resourceId}&from=${slotAt(8)}&to=${slotAt(12)}`);
    expect([free.status, free.body.slots.map((s: { startsAt: string }) => s.startsAt),
      (await pubGet(`${page.key}/slots?resourceId=${h.a.resourceId}&from=${slotAt(8)}&to=${slotAt(12)}`)).status])
      .toEqual([200, [slotAt(9), slotAt(10), slotAt(11)], 404]);
    const b0 = await tenantCounts(h.a.tenantId), y0 = "from=0000-12-31T23:00:00.000Z&to=0001-01-01T01:00:00.000Z";
    expect([(await pubGet(`${page.key}/slots?resourceId=${page.resourceId}&${y0}`)).status,
      (await bk(page, { startsAt: "0000-12-31T23:00:00.000Z" })).status, await tenantCounts(h.a.tenantId)]).toEqual([400, 400, b0]);
    const unpub = await provisionPage(h, h.a, { published: false }), real = page.key;
    const sw = Buffer.concat([Buffer.from(h.b.tenantId.replaceAll("-", ""), "hex"), Buffer.from(real.slice(5), "base64url").subarray(16)]);
    const otherSec = ["other", "secret", "z".repeat(32)].join("-");
    const forged = [
      "not-a-key", `zsb1_${"A".repeat(64)}`, signBookingKey(otherSec, { tenantId: h.a.tenantId, pageId: page.pageId }),
      `zsb1_${sw.toString("base64url")}`, real.slice(0, -1) + (real.endsWith("A") ? "B" : "A"), unpub.key,
      signBookingKey(KEY_SECRET, { tenantId: h.b.tenantId, pageId: page.pageId }),
    ];
    const bodies = new Set<string>();
    for (const k of forged) {
      const rd = await pubGet(encodeURIComponent(k)), wr = await book(encodeURIComponent(k), visitorBody(page.resourceId));
      expect([rd.status, wr.status], k).toEqual([404, 404]);
      bodies.add(JSON.stringify(rd.body)); bodies.add(JSON.stringify(wr.body));
    }
    expect([...bodies]).toEqual([JSON.stringify({ error: { code: "NotFound", message: "Not found", details: {} } })]);
    const bA = await tenantCounts(h.a.tenantId), bB = await tenantCounts(h.b.tenantId);
    for (const res of [h.b.resourceId, h.a.resourceId, randomUUID()]) expect((await book(page.key, visitorBody(res))).status).toBe(404);
    expect([await tenantCounts(h.a.tenantId), await tenantCounts(h.b.tenantId)]).toEqual([bA, bB]);
    for (const extra of [{ tenantId: h.b.tenantId }, { status: "linked" }, { source: "owner" }, { pageId: randomUUID() }])
      expect((await bk(page, extra)).status).toBe(400);
    expect((await pubGet(signBookingKey(PREVIOUS_KEY_SECRET, { tenantId: h.a.tenantId, pageId: page.pageId }))).status).toBe(200);
  });
  it("hides matches, replays keys, creates contacts, locks disclosure history, and protects victims", async () => {
    const page = await freshPage(h.a), tag = randomUUID().slice(0, 8), em = (p: string) => `${p}.${tag}@haldenrowe.example`;
    const known = await ownerContact(h.a, { displayName: "Known", email: em("known"), phone: "+447700900101" });
    await ownerContact(h.a, { displayName: "Other", email: em("other"), phone: "+447700900102" });
    const shapes = new Set<string>(), ids = [
      { email: em("fresh"), phone: "+447700900103" }, { email: em("known"), phone: null },
      { email: em("new"), phone: "+447700900101" }, { email: em("known"), phone: "+447700900102" },
    ];
    for (const [i, id] of ids.entries()) {
      const r = await bk(page, { ...id, startsAt: slotAt(9 + i) });
      expect(r.status).toBe(201);
      expect(publicBookingReplySchema.parse(r.body))
        .toMatchObject({ status: "confirmed", resourceId: page.resourceId, startsAt: slotAt(9 + i), endsAt: slotAt(10 + i) });
      shapes.add(JSON.stringify({ keys: Object.keys(r.body).sort(),
        hdrs: [...r.headers.entries()].filter(([n]) => n !== "date").sort() }));
    }
    const items = await rows<{ status: string; matched: string[] }>(
      "SELECT status, matched_contact_ids::text[] AS matched FROM intake_items WHERE tenant_id=$1 AND page_id=$2",
      [h.a.tenantId, page.pageId]);
    expect([shapes.size, items.map((x) => x.status).sort(), items.filter((x) => x.matched.includes(known.id)).length,
      items.some((x) => x.matched.length === 2)])
      .toEqual([1, ["new_contact", "possible_match", "possible_match", "possible_match"], 3, true]);
    const key = randomUUID(), body = visitorBody(page.resourceId, {
      startsAt: slotAt(13), phone: "+447700900111", consent: { email: true, sms: false }, notes: "  Hem only  ",
    });
    const first = await book(page.key, body, key);
    expect([first.status, await book(page.key, body, key)]).toEqual([201, expect.objectContaining({ status: 201, body: first.body })]);
    expect409(await book(page.key, { ...body, name: "Someone Else" }, key), "idempotency_key_reused");
    const [row] = await rows<{ status: string; notes: string; display_name: string; consent: string }>(
      "SELECT i.status, i.notes, c.display_name, (SELECT string_agg(channel||':'||status||':'||source, ',') FROM crm_contact_consent cc "
      + "WHERE cc.tenant_id=c.tenant_id AND cc.contact_id=c.id) AS consent FROM intake_items i JOIN crm_contacts c "
      + "ON c.tenant_id=i.tenant_id AND c.id=i.contact_id WHERE i.tenant_id=$1 AND i.id=$2", [h.a.tenantId, first.body.requestId]);
    expect(row).toMatchObject({ status: "new_contact", notes: "Hem only", display_name: "Mira Rowe",
      consent: `email:granted:intake:${first.body.requestId}` });
    const dp = await freshPage(h.a);
    const shown = (await pubGet(dp.key, { "X-Real-IP": nextIp() })).body.disclosure as { version: string; text: string };
    const dr = await bk(dp, { consent: { email: true, sms: false }, channel: "booking_page" });
    const prov = () => rows("SELECT channel::text, status::text, purpose, disclosure_version, disclosure_text, source, recorded_at "
      + "FROM intake_item_consent WHERE tenant_id=$1 AND intake_item_id=$2", [h.a.tenantId, dr.body.requestId]);
    const exp = [{ channel: "email", status: "granted", purpose: "marketing_updates", disclosure_version: shown.version,
      disclosure_text: shown.text, source: `booking_page:${dp.pageId}`, recorded_at: new Date(NOW) }];
    expect(await prov()).toEqual(exp);
    const edit = (v: string, t = "Different words") => svcQ(
      "UPDATE booking_pages SET disclosure_text=$4, disclosure_version=$3 WHERE tenant_id=$1 AND id=$2", [h.a.tenantId, dp.pageId, v, t]);
    await expect(edit(shown.version)).rejects.toThrow(/already names other text/);
    await edit("v2"); await expect(edit(shown.version, "Third words")).rejects.toThrow(/already names other text/);
    await edit(shown.version, shown.text); await edit("v2");
    expect(await prov()).toEqual(exp);
    expect409(await bk(dp, { startsAt: slotAt(10), consent: { email: true, sms: false } }), "disclosure_changed");
    const wh = [h.a.tenantId, dp.pageId];
    const rw = "UPDATE booking_page_disclosures SET text='Words never shown' WHERE tenant_id=$1 AND page_id=$2";
    const del = "DELETE FROM booking_page_disclosures WHERE tenant_id=$1 AND page_id=$2";
    for (const sql of [rw, del]) await expect(svcQ(sql, wh)).rejects.toMatchObject({ code: "42501" });
    await expect(h.database.runtimePool.query(rw, wh)).rejects.toMatchObject({ code: "42501" });
    for (const sql of [rw, del, "TRUNCATE booking_page_disclosures CASCADE"])
      await expect(h.database.pool.query(sql, sql.startsWith("TRUNCATE") ? [] : wh)).rejects.toThrow(/Disclosure history is append-only/);
    const vp = await freshPage(h.a), vt = randomUUID().slice(0, 8);
    const vic = await ownerContact(h.a, {
      displayName: "Elin Halden", email: `elin.${vt}@haldenrowe.example`, phone: "+447700900201",
      consent: { email: { status: "denied", source: "front-desk", recordedAt: "2026-10-01T10:00:00.000Z" }, sms: null },
    });
    const snap = async () => ({
      contact: await rows("SELECT display_name,normalized_email,e164_phone,updated_at FROM crm_contacts WHERE tenant_id=$1 AND id=$2",
        [h.a.tenantId, vic.id]),
      consent: await rows("SELECT channel::text,status::text,source,recorded_at FROM crm_contact_consent "
        + "WHERE tenant_id=$1 AND contact_id=$2 ORDER BY channel", [h.a.tenantId, vic.id]),
    });
    const vb = await snap(), cntB = await count("SELECT count(*) AS n FROM crm_contacts WHERE tenant_id=$1", [h.a.tenantId]);
    const vr = await bk(vp, {
      name: "Attacker Name", email: `ELIN.${vt}@HaldenRowe.example`, phone: "+447700900201", consent: { email: true, sms: true },
    });
    expect([vr.status, await snap(), await count("SELECT count(*) AS n FROM crm_contacts WHERE tenant_id=$1", [h.a.tenantId])])
      .toEqual([201, vb, cntB]);
    const item = (await intakeList("status=possible_match")).items.find((c) => c.id === vr.body.requestId)!;
    expect(item).toMatchObject({
      status: "possible_match", contactId: null, matchedContactIds: [vic.id],
      submitted: { name: "Attacker Name", email: `elin.${vt}@haldenrowe.example` },
      consent: {
        email: { status: "granted", purpose: "marketing_updates", disclosureVersion: "v1", source: `widget:${vp.pageId}`, recordedAt: NOW },
        sms: { status: "granted", source: `widget:${vp.pageId}` },
      },
    });
    const lk = await ownPost(`/v1/intake/items/${item.id}/link`, { contactId: vic.id });
    expect([lk.status, intakeItemOutputSchema.parse(lk.body).result])
      .toEqual([200, expect.objectContaining({ status: "linked", contactId: vic.id })]);
    const after = await snap();
    expect([after.contact[0]!.display_name, after.consent]).toEqual(["Elin Halden", [
      expect.objectContaining({ channel: "email", status: "denied", source: "front-desk" }),
      expect.objectContaining({ channel: "sms", status: "granted", source: `intake:${item.id}` }),
    ]]);
  });
});

describe("one transaction, input limits and owner review (P-8, P-9, P-10, P-12, P-14)", () => {
  const match = async (p: { key: string; resourceId: string }, sAt: string) => {
    const email = `review.${randomUUID().slice(0, 8)}@haldenrowe.example`;
    const contact = await ownerContact(h.a, { displayName: "Owner Copy", email });
    const r = await bk(p, { email, startsAt: sAt }); expect(r.status).toBe(201);
    return { itemId: r.body.requestId as string, contactId: contact.id };
  };
  it("handles concurrent slot race, slot-before-identity trigger, rollbacks, stale disclosure and input limits", async () => {
    const p1 = await freshPage(h.a), b1 = await tenantCounts(h.a.tenantId);
    const [a, b] = await Promise.all([bk(p1, { startsAt: slotAt(11) }), bk(p1, { startsAt: slotAt(11) })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(["slot_unavailable", "overlap"]).toContain((a.status === 409 ? a : b).body.error.details.reason);
    expect(await tenantCounts(h.a.tenantId)).toEqual({
      contacts: b1.contacts! + 1, consent: b1.consent, intake: b1.intake! + 1, intakeConsent: b1.intakeConsent,
      bookings: b1.bookings! + 1, actions: b1.actions! + 2, outbox: b1.outbox! + 2,
    });
    const p2 = await freshPage(h.a), tag = randomUUID().slice(0, 8);
    await ownerContact(h.a, { displayName: "Known", email: `taken.${tag}@haldenrowe.example`, phone: "+447700900401" });
    expect((await bk(p2, { startsAt: slotAt(14) })).status).toBe(201);
    await withTrigger(["crm_contacts", "intake_items", "intake_item_consent"],
      `IF NEW.tenant_id = '${h.a.tenantId}' THEN RAISE EXCEPTION 'identity before slot'; END IF;`, async () => {
        const bf = await tenantCounts(h.a.tenantId), reps = [];
        for (const id of [{ email: `unknown.${tag}@haldenrowe.example`, phone: "+447700900402" },
          { email: `taken.${tag}@haldenrowe.example`, phone: "+447700900401" }]) {
          const r = await bk(p2, { ...id, startsAt: slotAt(14), consent: { email: true, sms: true } });
          expect(r.status).toBe(409);
          reps.push({ body: r.body, headers: [...r.headers.entries()].filter(([n]) => n !== "date") });
        }
        expect([reps[0], reps[0]!.body.error.details.reason, await tenantCounts(h.a.tenantId)]).toEqual([reps[1], "slot_unavailable", bf]);
      });
    const p3 = await freshPage(h.a), b3 = await tenantCounts(h.a.tenantId), key = randomUUID();
    const bd = visitorBody(p3.resourceId, { phone: "+447700900301", consent: { email: true, sms: true } });
    await withTrigger("bookings",
      `IF NEW.source='website' AND NEW.resource_id='${p3.resourceId}' THEN RAISE EXCEPTION 'injected failure'; END IF;`, async () => {
        const r = await book(p3.key, bd, key);
        expect([r.status, JSON.stringify(r.body).includes("injected"), await tenantCounts(h.a.tenantId)]).toEqual([500, false, b3]);
      });
    expect((await book(p3.key, bd, key)).status).toBe(201);
    const p4 = await freshPage(h.a), b4 = await tenantCounts(h.a.tenantId);
    await withTrigger("outbox", "IF NEW.event_type LIKE 'booking.public_request%' THEN RAISE EXCEPTION 'injected failure'; END IF;",
      async () => {
        expect([(await bk(p4, { consent: { email: true, sms: false } })).status, await tenantCounts(h.a.tenantId)]).toEqual([500, b4]);
      });
    const p5 = await freshPage(h.a, { disclosureVersion: "v2" }), b5 = await tenantCounts(h.a.tenantId);
    expect409(await bk(p5, { consent: { email: true, sms: false } }), "disclosure_changed");
    expect(await tenantCounts(h.a.tenantId)).toEqual(b5);
    const p6 = await freshPage(h.a);
    expect([
      (await bk(p6, { notes: "x".repeat(9000) })).status, (await bk(p6, { website: "http://spam.example" })).status,
      (await call(h.app, "POST", `/public/v1/pages/${p6.key}/requests`, { body: visitorBody(p6.resourceId) })).status,
      (await bk(p6, {}, "owner-style-key")).status,
    ]).toEqual([413, 400, 400, 400]);
  });
  it("preserves disclosure text, replays legacy results, isolates review, pages cursors, serves hosted CSP/CORS", async () => {
    const page = await freshPage(h.a), email = `words.${randomUUID().slice(0, 8)}@haldenrowe.example`;
    const shown = (await pubGet(page.key, { "X-Real-IP": nextIp() })).body.disclosure as { version: string; text: string };
    const ct = await ownerContact(h.a, { email }), dr = await bk(page, { email, consent: { email: true, sms: false } });
    await svcQ("UPDATE booking_pages SET disclosure_text='Replacement words', disclosure_version='v2' WHERE tenant_id=$1 AND id=$2",
      [h.a.tenantId, page.pageId]);
    const ag = { disclosureVersion: shown.version, disclosureText: shown.text };
    expect((await intakeList("status=possible_match")).items.find((i) => i.id === dr.body.requestId)!.consent.email).toMatchObject(ag);
    expect(intakeItemOutputSchema.parse((await ownPost(`/v1/intake/items/${dr.body.requestId}/link`, { contactId: ct.id })).body)
      .result.consent.email).toMatchObject(ag);
    for (const erase of [false, true]) for (const verb of ["link", "reject"] as const) {
      const lp = await freshPage(h.a), lt = randomUUID().slice(0, 8), le = `leg.${lt}@haldenrowe.example`;
      const lc = await ownerContact(h.a, { email: le });
      const lr = await bk(lp, { email: le, startsAt: slotAt(verb === "link" ? 11 : 12), consent: { email: true, sms: true } });
      const k = randomUUID(), path = `/v1/intake/items/${lr.body.requestId}/${verb}`, bd = verb === "link" ? { contactId: lc.id } : {};
      const f = await ownPost(path, bd, h.a, k); expect(f.status).toBe(200);
      await h.database.pool.query(
        "UPDATE actions SET result = result #- '{consent,email,disclosureText}' #- '{consent,sms,disclosureText}' "
        + "WHERE tenant_id=$1 AND idempotency_key=$2", [h.a.tenantId, k]);
      if (erase) {
        await h.database.pool.query("DELETE FROM intake_item_consent WHERE tenant_id=$1 AND intake_item_id=$2",
          [h.a.tenantId, lr.body.requestId]);
        await svcQ("UPDATE booking_pages SET disclosure_text=$3, disclosure_version=$4 WHERE tenant_id=$1 AND id=$2",
          [h.a.tenantId, lp.pageId, `Later words ${lt}`, `v-${lt}`]);
      }
      expect(await ownPost(path, bd, h.a, k)).toMatchObject({ status: 200, body: f.body });
    }
    const rp = await freshPage(h.a), r1 = await match(rp, slotAt(9));
    expect(await ownPost(`/v1/intake/items/${r1.itemId}/reject`, {}))
      .toMatchObject({ status: 200, body: { result: { status: "rejected", contactId: null, reviewedAt: NOW } } });
    expect409(await ownPost(`/v1/intake/items/${r1.itemId}/link`, { contactId: r1.contactId }), "already_reviewed");
    const iso = await match(rp, slotAt(10));
    const foreign = await ownerContact(h.b, { displayName: "B", email: `b.${randomUUID().slice(0, 8)}@haldenrowe.example` });
    expect([(await intakeList("limit=100", h.b)).items.map((i) => i.id).includes(iso.itemId),
      (await ownPost(`/v1/intake/items/${iso.itemId}/link`, { contactId: iso.contactId }, h.b)).status,
      (await ownPost(`/v1/intake/items/${iso.itemId}/link`, { contactId: foreign.id })).status, (await pubGet("x/items")).status])
      .toEqual([false, 403, 403, 404]);
    const staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    for (const [m, p, b] of [
      ["GET", "/v1/intake/items", undefined], ["GET", "/v1/booking/pages", undefined],
      ["POST", `/v1/intake/items/${iso.itemId}/link`, { contactId: iso.contactId }],
      ["POST", `/v1/intake/items/${iso.itemId}/reject`, {}],
    ] as const) expect(await call(h.app, m, p, { token: staff.token, ...(b ? { key: randomUUID(), body: b } : {}) }))
      .toMatchObject({ status: 403, body: { error: { code: "Forbidden" } } });
    expect((await ownGet(`/v1/booking/bookings?resourceId=${page.resourceId}`, staff)).status).toBe(200);
    await match(rp, slotAt(11));
    const all = await intakeList("limit=100"), seen: string[] = [];
    for (let cursor: string | null = null; ; ) {
      const next = await intakeList(`limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      if (cursor) expect(next.nextOffset).toBeNull();
      seen.push(...next.items.map((i) => i.id)); if (!(cursor = next.nextCursor)) break;
    }
    expect(seen).toEqual(all.items.map((i) => i.id));
    for (const q of [`cursor=${(await intakeList("limit=2")).nextCursor}&offset=2`, "cursor=bm90LWEtY3Vyc29y"])
      expect((await ownGet(`/v1/intake/items?${q}`)).status).toBe(400);
    const pc = await freshPage(h.a), wb = await bk(pc, { name: "Ines Rowe", startsAt: slotAt(14) });
    expect(await bookingsOf(pc.resourceId)).toEqual([expect.objectContaining({
      source: "website", intakeItemId: wb.body.requestId,
      customer: { contactId: expect.any(String), name: "Ines Rowe", status: "new_contact" },
    })]);
    for (const b of await bookingsOf(h.a.resourceId)) expect(b).toMatchObject({ source: "owner", intakeItemId: null, customer: null });
    const pm = await match(pc, slotAt(15));
    const cust = async () => (await bookingsOf(pc.resourceId)).find((b) => b.intakeItemId === pm.itemId)?.customer;
    expect(await cust()).toEqual({ contactId: null, name: "Mira Rowe", status: "possible_match" });
    expect([(await ownPost(`/v1/intake/items/${pm.itemId}/link`, { contactId: pm.contactId })).status, await cust()])
      .toEqual([200, { contactId: pm.contactId, name: "Owner Copy", status: "linked" }]);
    const sum = (await ownGet("/v1/booking/pages")).body.items.find((i: { id: string }) => i.id === page.pageId);
    expect(sum).toMatchObject({ published: true, resourceIds: [page.resourceId], bookingUrl: `${PUBLIC_BASE_URL}/book/${sum.publicKey}` });
    expect([verifyBookingKey({ current: KEY_SECRET }, sum.publicKey), sum.embedScript.includes(`data-zs-booking="${sum.publicKey}"`),
      (await ownGet("/v1/booking/pages", h.b)).body.items.map((i: { id: string }) => i.id).includes(page.pageId)])
      .toEqual([{ tenantId: h.a.tenantId, pageId: page.pageId }, true, false]);
    const hosted = await h.app.request(`/book/${page.key}`), csp = hosted.headers.get("content-security-policy") ?? "";
    const html = await hosted.text();
    expect([hosted.status, csp.includes("script-src 'self'"), csp.includes("frame-ancestors *"), csp.includes("unsafe-inline"),
      hosted.headers.get("x-frame-options"), html.includes('src="/booker.js"'), html.includes(page.key),
      (await h.app.request("/book/zsb1_forged")).status]).toEqual([200, true, true, false, null, true, false, 404]);
    for (const a of ["/booker.js", "/booker.css", "/embed.js"]) {
      const f = await h.app.request(a); expect([f.status, f.headers.get("x-content-type-options")], a).toEqual([200, "nosniff"]);
    }
    const cors = await pubGet(page.key, { Origin: "https://evil.example" });
    expect([cors.status, cors.headers.get("access-control-allow-origin"),
      (await call(h.app, "GET", `/public/v1/pages/${page.key}`, { token: h.b.token })).body.businessName]).toEqual([200, null, "Tenant A"]);
  });
});

describe.each(["memory", "postgres"] as const)("abuse limits (P-10) in %s", (limiterStore) => {
  let lim: ApiHarness, now = Date.parse(NOW);
  beforeAll(async () => {
    lim = await createApiHarness({
      limiterStore, clock: { now: () => new Date(now) },
      publicIntake: {
        clientIp: { trustedProxies: ["10.0.0.0/8"] }, botCheck: async ({ token }) => token !== "bot",
        limits: { addressWrites: { limit: 2, windowMs: 600_000 }, addressReads: { limit: 3, windowMs: 600_000 },
          tenantWrites: { limit: 3, windowMs: 3_600_000 } },
      },
    });
  });
  afterAll(async () => lim.close());
  const post = (k: string, b: unknown, ip: string, xff = `198.51.100.250, ${ip}`, socket = "10.0.0.1") =>
    call(lim.app, "POST", `/public/v1/pages/${k}/requests`, { body: b, key: randomUUID(), headers: { "X-Forwarded-For": xff }, socket });
  const bd = (resId: string, hr: number, over: Record<string, unknown> = {}) =>
    visitorBody(resId, { startsAt: slotAt(hr), channel: "booking_page", name: "Limit Test", ...over });
  it("enforces write limits, trusted-proxy XFF, IPv6 /64 bucketing and bot checks", async () => {
    const pA = await provisionPage(lim, lim.a), rA = lim.a.resourceId;
    expect([(await post(pA.key, bd(rA, 9), "192.0.2.1")).status, (await post(pA.key, bd(rA, 10), "192.0.2.1")).status]).toEqual([201, 201]);
    const ref = await post(pA.key, bd(rA, 11), "192.0.2.1");
    expect([ref.status, ref.body.error.code, Number(ref.headers.get("retry-after")),
      (await post(pA.key, bd(rA, 11), "192.0.2.2")).status, (await post(pA.key, bd(rA, 12), "192.0.2.3")).status])
      .toEqual([429, "RateLimited", 600, 201, 429]);
    expect([(await post("zsb1_forged", bd(rA, 13), "192.0.2.4")).status, (await post("zsb1_forged", bd(rA, 13), "192.0.2.4")).status,
      (await post("zsb1_forged", bd(rA, 13), "192.0.2.4")).status]).toEqual([404, 404, 429]);
    now += 600_000; expect((await post(pA.key, bd(rA, 13), "192.0.2.1")).status).toBe(429);
    now += 3_000_000; expect((await post(pA.key, bd(rA, 13), "192.0.2.1")).status).toBe(201);
    const rd = (xff: string) =>
      call(lim.app, "GET", `/public/v1/pages/${pA.key}`, { headers: { "X-Forwarded-For": xff }, socket: "10.0.0.1" });
    for (let i = 0; i < 3; i++) expect((await rd(`203.0.113.${i}, 192.0.2.50, 10.0.0.2`)).status).toBe(200);
    expect([(await rd("203.0.113.99, 192.0.2.50, 10.0.0.2")).status, (await rd("192.0.2.51, 10.0.0.2")).status,
      (await rd("[::ffff:192.0.2.51]:443")).status, (await rd("192.0.2.51:8080")).status, (await rd("192.0.2.51")).status])
      .toEqual([429, 200, 200, 200, 429]);
    const pB = await provisionPage(lim, lim.b), dir = (xff: string) => post(pB.key, bd(lim.b.resourceId, 10), "", xff, "203.0.113.77");
    expect((await dir("192.0.2.70")).status).not.toBe(429);
    expect((await dir("192.0.2.71")).status).not.toBe(429);
    expect((await dir("192.0.2.72")).status).toBe(429);
    const v6 = (s: string) => call(lim.app, "GET", `/public/v1/pages/${pB.key}`, { socket: s });
    for (let i = 1; i <= 3; i++) expect((await v6(`2001:db8:1:2::${i}`)).status).toBe(200);
    expect([(await v6("2001:db8:1:2:ffff:ffff:ffff:ffff")).status, (await v6("2001:db8:1:3::1")).status,
      (await post(pB.key, bd(lim.b.resourceId, 9, { botToken: "bot" }), "192.0.2.60")).status]).toEqual([429, 200, 400]);
  });
});

describe("shared limiter unavailable (P-10)", () => {
  let out: ApiHarness, inner: RateLimiter | undefined;
  beforeAll(async () => {
    out = await createApiHarness({ publicIntake: { limiter: { take: (c, o) => inner!.take(c, o) } } });
    inner = createPostgresRateLimiter(createScopedDatabase(out.database.runtimePool, { lockTimeoutMs: 200 }), clock);
  });
  afterAll(async () => out.close());
  it("answers retryable 503 on lock timeout and dropped connection, then recovers", async () => {
    const page = await provisionPage(out, out.a), holder = await out.database.pool.connect();
    try {
      await holder.query("BEGIN"); await holder.query("LOCK TABLE rate_limit_buckets IN EXCLUSIVE MODE");
      const r = await call(out.app, "GET", `/public/v1/pages/${page.key}`, { socket: "192.0.2.80" });
      expect([r.status, r.body.error.code, r.headers.get("retry-after"), r.headers.get("cache-control")])
        .toEqual([503, "Unavailable", "1", "no-store"]);
    } finally { await holder.query("ROLLBACK"); holder.release(); }
    expect((await call(out.app, "GET", `/public/v1/pages/${page.key}`, { socket: "192.0.2.80" })).status).toBe(200);
    const rt = createScopedDatabase(out.database.runtimePool), prev = inner;
    inner = createPostgresRateLimiter({
      ...rt, withoutTenant: (w, o) => rt.withoutTenant(async (tx) => {
        const pid = (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        await out.database.pool.query("SELECT pg_terminate_backend($1)", [pid]);
        await new Promise((r) => setTimeout(r, 200)); return w(tx);
      }, o),
    }, clock);
    try {
      const r = await call(out.app, "GET", `/public/v1/pages/${page.key}`, { socket: "192.0.2.81" });
      expect([r.status, r.body.error.code, r.headers.get("retry-after")]).toEqual([503, "Unavailable", "1"]);
    } finally { inner = prev; }
  });
});
