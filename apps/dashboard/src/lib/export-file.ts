/** data-export.md EX-11: reads an export page by page and builds one ZIP of CSV files in the browser. Nothing here is stored. */
import { EXPORT_COLUMNS, EXPORT_FILES, type ExportCell, type ExportFile, type ExportPage, type ExportStartRead } from "@zs/contracts";
import { ApiError, defaultMessage } from "./api/errors";
import type { ZsApi } from "./api/types";
import { plural } from "./plural";
import { PRODUCT_NAME } from "./product";
import { zonedDateKey } from "./time";

export const EXPORT_LISTS: Readonly<Record<ExportFile, { label: string; holds: string }>> = {
  contacts: { label: "Customers", holds: "names, emails, phone numbers and what they agreed to" },
  deals: { label: "Deals", holds: "stage, value and where each one came from" },
  bookings: { label: "Bookings", holds: "times and customers, cancelled ones too" },
  replies: { label: "Inbox replies", holds: "every reply with its text, drafts too" },
  "company-facts": { label: "Company facts", holds: "hours, services and policies, and who set them" },
  approvals: { label: "Approvals", holds: "what was asked, who decided and when" },
  actions: { label: "Activity", holds: "every action, who did it and how it ended" },
};
export const NOT_EXPORTED = [
  "website requests without a booking", "received email", "company details looked up for a customer", "your site and its images",
  "outreach campaigns", "texts and automatic messages", "voicemails", "transcripts", "your team list", "your agents' tasks", "connected accounts",
  "your plan and payments",
] as const;

type Row = ExportPage["items"][number];
/** What is read so far. A failed read keeps it, so the next try goes on from the same page of the same export. */
export interface ExportJob {
  readonly id: string; readonly startedAt: string; readonly total: number;
  readonly rows: Record<ExportFile, Row[]>; readonly next: Partial<Record<ExportFile, string | null>>;
}
export const newExportJob = (id: string, start: ExportStartRead): ExportJob => ({
  id, startedAt: start.startedAt, total: EXPORT_FILES.reduce((n, f) => n + (start.rows[f] ?? 0), 0),
  rows: Object.fromEntries(EXPORT_FILES.map((f) => [f, [] as Row[]])) as Record<ExportFile, Row[]>, next: {},
});
export const rowsRead = (job: ExportJob) => EXPORT_FILES.reduce((n, f) => n + job.rows[f].length, 0);

export async function readExport(
  api: Pick<ZsApi, "getExportPage">, job: ExportJob, onPage: (file: ExportFile) => void, signal: AbortSignal,
): Promise<void> {
  for (const file of EXPORT_FILES) {
    while (job.next[file] !== null) {
      signal.throwIfAborted();
      onPage(file);
      const after = job.next[file], page = await api.getExportPage(job.id, file, after, { signal });
      // A page that points at itself would be read forever.
      if (page.nextAfter !== null && page.nextAfter === after) throw new ApiError("invalid_response", defaultMessage("invalid_response"));
      job.rows[file].push(...page.items); job.next[file] = page.nextAfter;
    }
  }
  signal.throwIfAborted();
}

/**
 * A spreadsheet runs a cell that starts with = + - or @ as a formula, and customers type their own names and notes. Where the
 * list separator is ";" a quote inside a line protects nothing, so a cell can also start after each ; tab or line break.
 */
const FORMULA = /(^|\r\n|[;\t\r\n])(?=(?:"|[^\S\t\r\n])*[=+\-@＝＋－＠])/g, PHONE = /^\+[1-9][0-9]{1,14}$/;
export function csvCell(value: ExportCell): string {
  if (value === null) return "";
  const text = typeof value === "string" && !PHONE.test(value) ? value.replace(FORMULA, "$1'") : String(value);
  return /[",;\t\r\n]|^\s|\s$/.test(text) ? `"${text.replaceAll("\"", "\"\"")}"` : text;
}
/** UTF-8 with a byte order mark, so Excel reads accents, and CRLF lines (RFC 4180). */
export const toCsv = (columns: readonly string[], rows: readonly Row[]) =>
  `\uFEFF${[columns, ...rows.map((r) => columns.map((c) => r[c] ?? null))].map((line) => `${line.map(csvCell).join(",")}\r\n`).join("")}`;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc32 = (data: Uint8Array) => {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
type Bytes = Uint8Array<ArrayBuffer>;
/** Little-endian fields, each [bytes, value]. */
function fields(list: readonly (readonly [2 | 4, number])[]): Bytes {
  const view = new DataView(new ArrayBuffer(list.reduce((n, [size]) => n + size, 0)));
  let at = 0;
  for (const [size, value] of list) {
    if (size === 2) view.setUint16(at, value, true); else view.setUint32(at, value, true);
    at += size;
  }
  return new Uint8Array(view.buffer);
}
const bytesIn = (parts: readonly Bytes[]) => parts.reduce((n, p) => n + p.byteLength, 0);
/** Every size and offset in a plain ZIP has 32 bits, so a larger file would carry wrong ones. */
const ZIP_LIMIT = 0xffff_ffff;
const TOO_LARGE = "Your records are too large for one ZIP file, so none was made.";
/** A plain ZIP with stored (uncompressed) entries and UTF-8 names. */
export function zip(files: readonly { name: string; text: string }[], at: Date, limit = ZIP_LIMIT): Bytes[] {
  const encoder = new TextEncoder(), body: Bytes[] = [], index: Bytes[] = [];
  const time = (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1);
  const date = ((at.getUTCFullYear() - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate();
  for (const file of files) {
    const name = encoder.encode(file.name), data = encoder.encode(file.text), offset = bytesIn(body);
    const shared = [[2, 20], [2, 0x0800], [2, 0], [2, time], [2, date], [4, crc32(data)], [4, data.byteLength], [4, data.byteLength],
      [2, name.byteLength], [2, 0]] as const;
    body.push(fields([[4, 0x04034b50], ...shared]), name, data);
    index.push(fields([[4, 0x02014b50], [2, 20], ...shared, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), name);
  }
  if (bytesIn(body) + bytesIn(index) > limit) throw new ApiError("invalid_response", TOO_LARGE);
  const end = fields([[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length],
    [4, bytesIn(index)], [4, bytesIn(body)], [2, 0]]);
  return [...body, ...index, end];
}

function about(job: ExportJob, business: string | undefined): string {
  return [
    `Your business data from ${PRODUCT_NAME}`, "",
    ...(business ? [`Business: ${business.replace(/\s+/g, " ")}`] : []), `Export started: ${job.startedAt}`, `Export ID: ${job.id}`, "",
    "Files",
    ...EXPORT_FILES.map((f) =>
      `- ${f}.csv: ${plural(job.rows[f].length, "row", "rows")}. ${EXPORT_LISTS[f].label}: ${EXPORT_LISTS[f].holds}.`),
    "", "How to read them",
    "- Each file is a table: text in UTF-8, with a comma between the columns.",
    "- If your spreadsheet app shows a file in one column, import it and choose the comma as the separator.",
    "- To keep the + of phone numbers, import the phone columns as text.",
    "- A contactId, or a customerContactId in bookings.csv, is the id of a row in contacts.csv.",
    "- Times are in UTC. Hours in company-facts.csv are in your business's own time zone.",
    "- valueMinor in deals.csv is in the smallest unit of its currency: 125000 with USD is 1,250.00 US dollars.",
    "- Where a text, or a line or part of it, starts with =, +, - or @, an apostrophe is added in front, so that a spreadsheet does not"
      + " run it as a formula. Phone numbers have none.",
    "- This is not one moment in time. A record that changed during the export is as it was when its list was read, and one that was"
      + " being saved at the start can be missing.",
    "- Names, notes and replies are as people wrote them. A password or booking link typed into one is in the file.",
    "", "Not in this export",
    ...NOT_EXPORTED.map((x) => `- ${x}`), "- the passwords, keys and access tokens of your accounts",
    "", "These files hold personal details of your customers. Keep them somewhere safe.", "",
  ].join("\r\n");
}
export interface ExportArchive {
  readonly name: string; readonly rows: number; readonly files: readonly { name: string; text: string }[]; readonly blob: Blob;
}
export function exportArchive(job: ExportJob, options: { business?: string | undefined; zone: string }): ExportArchive {
  const files = [{ name: "about.txt", text: about(job, options.business) },
    ...EXPORT_FILES.map((f) => ({ name: `${f}.csv`, text: toCsv(EXPORT_COLUMNS[f], job.rows[f]) }))];
  return {
    name: `business-export-${zonedDateKey(job.startedAt, options.zone)}.zip`, rows: rowsRead(job), files,
    blob: new Blob(zip(files, new Date(job.startedAt)), { type: "application/zip" }),
  };
}
