// Owner data export (data-export.md EX-4..EX-6, EX-8, EX-11): the saved file, the client calls, the demo and the screen.
import { crc32 } from "node:zlib";
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { EXPORT_COLUMNS, EXPORT_DAILY_LIMIT, EXPORT_FILES, exportPageSchema, type ExportFile, type ExportPage } from "@zs/contracts";
import { EXPORT_OWNER_ONLY, ExportView } from "../src/components/account/export-view";
import { createApi } from "../src/lib/api";
import {
  csvCell, EXPORT_LISTS, exportArchive, newExportJob, NOT_EXPORTED, readExport, rowsRead, toCsv, type ExportJob, zip,
} from "../src/lib/export-file";
import { has, lacks, renderClean } from "./dashboard-kit";
import { ACTION_ID, expectCalls, httpClient, ikey, json, makeDemo, rej, uid } from "./fixture-kit";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push() {}, replace() {} }), usePathname: () => "/account/export",
}));
const AT = "2026-12-24T02:30:44.000Z", LATER = "2026-12-24T03:30:44.000Z";
const START = { startedAt: AT, expiresAt: LATER, rows: { contacts: 3, deals: 1 } };
const HOUR = 3_600_000;
const live = () => new AbortController().signal;
/** Answers each call from a list of pages per file; files without one are empty. */
function pagesOf(pages: Partial<Record<ExportFile, (ExportPage | Error)[]>>) {
  const calls: [string, ExportFile, string | null | undefined][] = [], signals: (AbortSignal | undefined)[] = [];
  return { calls, signals, api: { getExportPage: async (id: string, file: ExportFile, after?: string | null, o?: { signal?: AbortSignal }) => {
    calls.push([id, file, after]); signals.push(o?.signal);
    const next = pages[file]?.shift() ?? { file, items: [], nextAfter: null };
    if (next instanceof Error) throw next;
    return next;
  } } };
}
/** Reads the ZIP through its index, as an unpacker does, and checks every size and checksum. */
async function unzip(blob: Blob) {
  const buf = Buffer.from(await blob.arrayBuffer()), end = buf.length - 22;
  expect([buf.readUInt32LE(end), buf.readUInt16LE(end + 8), buf.readUInt16LE(end + 10), buf.readUInt16LE(end + 20)])
    .toEqual([0x06054b50, 8, 8, 0]);
  let at = buf.readUInt32LE(end + 16);
  expect(at + buf.readUInt32LE(end + 12)).toBe(end);
  const files: Record<string, string> = {};
  for (let i = 0; i < buf.readUInt16LE(end + 10); i += 1) {
    const [size, nameSize, local] = [buf.readUInt32LE(at + 24), buf.readUInt16LE(at + 28), buf.readUInt32LE(at + 42)];
    const name = buf.toString("utf8", at + 46, at + 46 + nameSize), from = local + 30 + nameSize, data = buf.subarray(from, from + size);
    expect([buf.readUInt32LE(at), buf.readUInt32LE(local), buf.toString("utf8", local + 30, from)]).toEqual([0x02014b50, 0x04034b50, name]);
    // The local header repeats the index entry: flags, method, time, checksum and both sizes.
    expect(buf.subarray(local + 4, local + 30)).toEqual(buf.subarray(at + 6, at + 32));
    expect([buf.readUInt16LE(at + 8), buf.readUInt16LE(at + 10), buf.readUInt32LE(at + 16), buf.readUInt32LE(at + 20)])
      .toEqual([0x0800, 0, crc32(data), size]);
    files[name] = data.toString("utf8"); at += 46 + nameSize;
  }
  expect(at).toBe(end);
  return files;
}

describe("the saved file (EX-11)", () => {
  it("writes cells a spreadsheet reads back, and never as a formula, whichever separator it uses", () => {
    const cells: [Parameters<typeof csvCell>[0], string][] = [
      [null, ""], [0, "0"], [125000, "125000"], [-5, "-5"], ["Zoë 山", "Zoë 山"], ["a,b", "\"a,b\""], ["a;b", "\"a;b\""], ["say \"hi\"", "\"say \"\"hi\"\"\""],
      ["two\r\nlines", "\"two\r\nlines\""], [" padded", "\" padded\""], ["+15555550101", "+15555550101"],
      ["=HYPERLINK(\"http://x.example\",\"pay\")", "\"'=HYPERLINK(\"\"http://x.example\"\",\"\"pay\"\")\""],
      ["=1+1", "'=1+1"], ["+1+cmd|' /C calc'!A0", "'+1+cmd|' /C calc'!A0"], ["-2+3", "'-2+3"], ["@SUM(A1)", "'@SUM(A1)"],
      ["\t=1", "\"\t'=1\""], ["\r=1", "\"\r'=1\""], ["\n\n=1", "\"\n\n'=1\""], ["ends ", "\"ends \""],
      ...["＝", "＋", "－", "＠"].map((sign): [string, string] => [`${sign}1+1`, `'${sign}1+1`]),
      // With ";" or a tab as the separator the opening quote stands inside a line, so a new cell starts after each of them.
      ["x;=1+1;y", "\"x;'=1+1;y\""], ["x\t=1+1", "\"x\t'=1+1\""], ["hi\n=1+1;", "\"hi\n'=1+1;\""], ["hi\r\n+1", "\"hi\r\n'+1\""],
      ["x; \"=1+1\"", "\"x;' \"\"=1+1\"\"\""], [" =1", "' =1"], ["\"=1\"", "\"'\"\"=1\"\"\""], ["x;+15555550101", "\"x;'+15555550101\""],
      ["2+2=4, a-b; c@d", "\"2+2=4, a-b; c@d\""],
    ];
    expect(cells.map(([v]) => csvCell(v))).toEqual(cells.map(([, text]) => text));
    expect(toCsv(["id", "name"], [{ id: "1", name: "A", secret: "x" }, { id: "2" }])).toBe("\uFEFFid,name\r\n1,A\r\n2,\r\n");
  });

  it("makes no ZIP that is too large for its own size fields", () => {
    const files = [{ name: "a.csv", text: "Zoë" }], at = new Date("2026-12-23T05:00:00.000Z");
    // 30 + 46 bytes of headers, the name twice, and the text; the closing record is not counted by any field.
    const size = 30 + 46 + 2 * 5 + 4, made = zip(files, at, size);
    expect(made.reduce((n, part) => n + part.byteLength, 0)).toBe(size + 22);
    expect(() => zip(files, at, size - 1)).toThrow("Your records are too large for one ZIP file, so none was made.");
  });

  it("holds one CSV per list and a note, in a ZIP that unpacks", async () => {
    const job = newExportJob(ACTION_ID, START);
    job.rows.contacts.push({ id: uid(1), name: "=cmd()", email: "zoë@example.test", phone: "+15555550101" });
    job.rows["company-facts"].push({ fact: "policy", label: "Refunds", value: "Within 14 days\nwith a receipt", setBy: null, setAt: null });
    const made = exportArchive(job, { business: "Corner\nBakery", zone: "America/New_York" }), files = await unzip(made.blob);
    expect([made.name, made.rows, made.blob.type]).toEqual(["business-export-2026-12-23.zip", 2, "application/zip"]);
    // The entries carry the start of the export in UTC: 02:30:44 on 24 December 2026.
    const head = Buffer.from(await made.blob.arrayBuffer());
    expect([head.readUInt16LE(10), head.readUInt16LE(12)]).toEqual([2 * 2048 + 30 * 32 + 22, (2026 - 1980) * 512 + 12 * 32 + 24]);
    expect(files).toEqual(Object.fromEntries(made.files.map((f) => [f.name, f.text])));
    expect(Object.keys(files)).toEqual(["about.txt", ...EXPORT_FILES.map((f) => `${f}.csv`)]);
    for (const f of EXPORT_FILES) expect(files[`${f}.csv`]!.split("\r\n")[0], f).toBe(`\uFEFF${EXPORT_COLUMNS[f].join(",")}`);
    has(files["contacts.csv"]!, `\r\n${uid(1)},'=cmd(),zoë@example.test,+15555550101,,`);
    has(files["company-facts.csv"]!, "\r\npolicy,Refunds,\"Within 14 days\nwith a receipt\",,\r\n");
    has(files["about.txt"]!, "Business: Corner Bakery\r\n", `Export started: ${AT}`, `Export ID: ${ACTION_ID}`, "- contacts.csv: 1 row. Customers:",
      "- deals.csv: 0 rows.", ...NOT_EXPORTED.map((x) => `- ${x}\r\n`), "125000 with USD is 1,250.00 US dollars",
      "A password or booking link typed into one is in the file.", "an apostrophe is added in front", "choose the comma as the separator",
      "This is not one moment in time.", "a customerContactId in bookings.csv");
  });

  it("reads every page of every list, and goes on from the page that failed", async () => {
    const job = newExportJob(ACTION_ID, START), row = (n: number) => ({ id: uid(n) }), offline = new Error("offline");
    const { api, calls, signals } = pagesOf({ contacts: [{ file: "contacts", items: [row(1), row(2)], nextAfter: uid(2) }, offline,
      { file: "contacts", items: [row(3)], nextAfter: null }] });
    const seen: [ExportFile, number][] = [], onPage = (f: ExportFile) => seen.push([f, rowsRead(job)]);
    expect(job.total).toBe(4);
    await expect(readExport(api, job, onPage, live())).rejects.toBe(offline);
    const stop = live(); await readExport(api, job, onPage, stop);
    expect(signals.at(-1)).toBe(stop);
    expect(job.rows.contacts.map((r) => r.id)).toEqual([uid(1), uid(2), uid(3)]);
    expect(calls).toEqual([[ACTION_ID, "contacts", undefined], [ACTION_ID, "contacts", uid(2)], [ACTION_ID, "contacts", uid(2)],
      ...EXPORT_FILES.slice(1).map((f) => [ACTION_ID, f, undefined])]);
    expect(seen.slice(0, 4)).toEqual([["contacts", 0], ["contacts", 2], ["contacts", 2], ["deals", 3]]);
  });

  it("stops at a page that points at itself, and when the person leaves", async () => {
    const same = { file: "contacts" as const, items: [], nextAfter: uid(1) }, looping = pagesOf({ contacts: [same, { ...same }] });
    await rej(readExport(looping.api, newExportJob(ACTION_ID, START), () => undefined, live()), { kind: "invalid_response" });
    const gone = new AbortController(), left = pagesOf({}), job: ExportJob = newExportJob(ACTION_ID, START);
    await expect(readExport(left.api, job, (f) => { if (f === "deals") gone.abort(); }, gone.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(left.calls.map(([, f]) => f)).toEqual(["contacts", "deals"]);
    const late = new AbortController(), last = newExportJob(ACTION_ID, START);
    await expect(readExport(pagesOf({}).api, last, (f) => { if (f === "actions") late.abort(); }, late.signal)).rejects.toMatchObject(
      { name: "AbortError" });
  });
});

describe("the calls (EX-4, EX-6, EX-8)", () => {
  it("starts with a key, pages by the last ID, and accepts a newer server's extra file and field", async () => {
    const page = { file: "contacts", items: [{ id: uid(1), name: null, added: "x" }], nextAfter: uid(1) };
    const { api, calls } = httpClient([json(201, { actionId: ACTION_ID, result: { ...START, rows: { ...START.rows, invoices: 2 }, more: 1 } }),
      json(200, page), json(200, { ...page, nextAfter: null }), json(200, { file: "payloads", items: [], nextAfter: null })]);
    const started = await api.startExport({ idempotencyKey: "k-1" });
    expect([started.actionId, newExportJob(started.actionId, started.result).total]).toEqual([ACTION_ID, 4]);
    expect(await api.getExportPage(ACTION_ID, "contacts")).toEqual(page);
    const leave = new AbortController();
    expect((await api.getExportPage(ACTION_ID, "contacts", uid(1), { signal: leave.signal })).nextAfter).toBeNull();
    leave.abort(); expect([calls[1], calls[2]].map((c) => c!.init.signal?.aborted ?? false)).toEqual([false, true]);
    expectCalls(calls, [["POST", "/api/v1/exports", { key: "k-1", body: {} }],
      ["GET", `/api/v1/exports/${ACTION_ID}/files/contacts`], ["GET", `/api/v1/exports/${ACTION_ID}/files/contacts?after=${uid(1)}`]]);
    await rej(api.getExportPage(ACTION_ID, "contacts"), { kind: "invalid_response" });
    await expect(api.startExport({ idempotencyKey: "" })).rejects.toThrow(TypeError);
  });

  it.each([["export_limit", /5 exports in the last 24 hours\. Try again tomorrow/], ["export_expired", /Start a new one/]])(
    "explains %s in plain words", async (reason, copy) => {
      const { api } = httpClient([json(409, { error: { code: "Conflict", message: "x", details: { reason } } })]);
      await rej(api.startExport({ idempotencyKey: "k" }), { kind: "conflict", reason, message: expect.stringMatching(copy) });
    });

  it("gives the demo the same rules: owners, five a day, one hour, a replay costs none", async () => {
    const demo = makeDemo(), job = newExportJob(...Object.values(await demo.startExport(ikey(1))) as [string, typeof START]);
    await readExport(demo, job, () => undefined, live());
    expect(rowsRead(job)).toBe(job.total);
    for (const f of EXPORT_FILES) {
      expect(job.rows[f].length, f).toBeGreaterThan(0);
      for (const r of job.rows[f]) expect(Object.keys(r), f).toEqual([...EXPORT_COLUMNS[f]]);
      exportPageSchema.parse(await demo.getExportPage(job.id, f));
    }
    expect(new Set(job.rows.contacts.map((r) => r.id)).size).toBe(15);
    expect((await demo.startExport(ikey(1))).actionId).toBe(job.id);
    for (let i = 2; i <= EXPORT_DAILY_LIMIT; i += 1) await demo.startExport(ikey(i));
    await rej(demo.startExport(ikey(9)), { reason: "export_limit" });
    await rej(demo.getExportPage(uid(77), "contacts"), { kind: "not_found" });
    demo.advance(HOUR); await rej(demo.getExportPage(job.id, "contacts"), { reason: "export_expired" });
    demo.actAs("staff");
    await rej(demo.getExportPage(job.id, "contacts"), { kind: "forbidden" }); await rej(demo.startExport(ikey(10)), { kind: "forbidden" });
    demo.actAs("owner"); demo.advance(24 * HOUR); await demo.startExport(ikey(11));
  });
});

describe("the screen (EX-11)", () => {
  it("tells an owner what is and is not in the file, and shows staff nothing to start", () => {
    const owner = renderClean(h(ExportView)), staff = renderClean(h(ExportView), { staff: true });
    has(owner, "Export your data", "Start export", ...EXPORT_FILES.map((f) => EXPORT_LISTS[f].label), NOT_EXPORTED[0], "are never in it", "unless somebody typed one into a note or a reply");
    lacks(owner, EXPORT_OWNER_ONLY, "Save ZIP file"); expect(owner).not.toMatch(/everything/i);
    has(staff, EXPORT_OWNER_ONLY); lacks(staff, "Start export");
    expect(createApi({ mode: "demo" }).api.startExport).toBeTypeOf("function");
  });
});
