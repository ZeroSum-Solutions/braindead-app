// DL-11: deterministic header mapping, integer price parsing, SKU diffing, and canonical digests.
import { createHash } from "node:crypto";
import {
  CATALOG_FIELD_NAMES, CATALOG_MAX_ATTRIBUTES, CATALOG_MAX_PRICE_MINOR, isActiveCurrencyCode,
  type Bbox, type CatalogFieldName, type CatalogFields, type DoclingResult, type DoclingRow,
  type IntakeDiffOp, type IntakeInvalidReason,
} from "@zs/contracts";

const SKU_MAX = 64, TITLE_MAX = 300, ATTR_KEY_MAX = 60, ATTR_VALUE_MAX = 500;
const SYNONYMS = Object.freeze({
  sku: [
    "sku", "itemno", "itemnumber", "itemcode", "partno", "partnumber", "productcode", "productno",
    "article", "articleno", "code", "style", "stylenumber", "stylecode", "model", "modelno",
  ],
  title: ["title", "name", "productname", "itemname", "product", "item"],
  description: ["description", "desc", "details", "productdescription", "itemdescription"],
  price: ["price", "unitprice", "retail", "retailprice", "msrp", "rrp", "listprice", "sellingprice", "saleprice"],
  currency: ["currency", "curr", "ccy", "currencycode"],
});
type MappedField = keyof typeof SYNONYMS;

export const normalizeHeader = (header: string): string => header.toLowerCase().replace(/[^a-z0-9]/g, "");
const ZERO_DECIMAL = new Set([
  "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF",
]);
const THREE_DECIMAL = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);
export const minorUnitExponent = (currency: string): number =>
  ZERO_DECIMAL.has(currency) ? 0 : THREE_DECIMAL.has(currency) ? 3 : 2;

const groupsOfThree = (text: string, mark: string): boolean => {
  const parts = text.split(mark);
  return parts[0]!.length >= 1 && parts[0]!.length <= 3 && parts.slice(1).every((p) => p.length === 3);
};

/** Parses localized prices into integer minor units using BigInt; null if invalid or overflowing. */
export function parsePrice(cell: string, currency: string): number | null {
  const compact = cell.replace(/[\s\u00a0\u202f]/g, "").replace(/^[$€£¥₹]/u, "").replace(/[$€£¥₹]$/u, "");
  if (!/^(\d[\d.,]*|[.,]\d+)$/.test(compact)) return null;
  const lastDot = compact.lastIndexOf("."), lastComma = compact.lastIndexOf(",");
  let whole: string, fraction = "";
  if (lastDot >= 0 && lastComma >= 0) {
    const dec = lastDot > lastComma ? "." : ",", thou = dec === "." ? "," : ".";
    const at = compact.lastIndexOf(dec), head = compact.slice(0, at);
    if (head.includes(dec) || !groupsOfThree(head, thou)) return null;
    whole = head.split(thou).join(""); fraction = compact.slice(at + 1);
  } else if (lastDot >= 0 || lastComma >= 0) {
    const mark = lastDot >= 0 ? "." : ",", at = compact.lastIndexOf(mark), after = compact.slice(at + 1);
    if (compact.split(mark).length - 1 > 1) {
      if (!groupsOfThree(compact, mark)) return null;
      whole = compact.split(mark).join("");
    } else if (mark === "," && after.length === 3 && at >= 1 && at <= 3) {
      whole = compact.slice(0, at) + after;
    } else { whole = compact.slice(0, at); fraction = after; }
  } else whole = compact;
  whole = whole || "0";
  if (!/^\d+$/.test(whole) || (fraction !== "" && !/^\d+$/.test(fraction))) return null;
  const exp = minorUnitExponent(currency);
  if (/[^0]/.test(fraction.slice(exp))) return null;
  const minor = BigInt(whole) * 10n ** BigInt(exp) + BigInt(fraction.slice(0, exp).padEnd(exp, "0") || "0");
  return minor > BigInt(CATALOG_MAX_PRICE_MINOR) ? null : Number(minor);
}

interface MappedRow {
  readonly rowIndex: number; readonly pageNo: number; readonly bbox: Bbox; readonly snippet: string;
  readonly cells: readonly string[]; readonly fields: CatalogFields | null; readonly invalid: IntakeInvalidReason | null;
}
interface ColumnMap {
  readonly fields: Partial<Record<MappedField, number>>;
  readonly attributes: readonly { readonly index: number; readonly key: string }[];
  readonly headers: readonly string[];
}

function mapColumns(headers: readonly string[]): ColumnMap {
  const norm = headers.map(normalizeHeader), used = new Set<number>();
  const fields: Partial<Record<MappedField, number>> = {};
  for (const field of Object.keys(SYNONYMS) as MappedField[]) {
    const at = norm.findIndex((h, i) => !used.has(i) && (SYNONYMS[field] as readonly string[]).includes(h));
    if (at >= 0) { fields[field] = at; used.add(at); }
  }
  const attributes = headers.flatMap((h, index) =>
    used.has(index) ? [] : [{ index, key: h.trim().slice(0, ATTR_KEY_MAX) || `column_${index + 1}` }]);
  return { fields, attributes, headers: norm };
}

const isBlank = (cells: readonly string[]) => cells.every((c) => c.trim() === "");
const isRepeatHeader = (cells: readonly string[], headers: readonly string[]) =>
  cells.some((c) => c.trim() !== "") && cells.every((c, i) => normalizeHeader(c) === (headers[i] ?? ""));
const cellOf = (row: DoclingRow, cols: ColumnMap, field: MappedField) => {
  const at = cols.fields[field];
  return at === undefined ? "" : (row.cells[at] ?? "").trim();
};

export function mapResult(result: DoclingResult, defaultCurrency: string): MappedRow[] {
  const raw: { readonly row: DoclingRow; readonly columns: ColumnMap }[] = [];
  for (const table of result.tables) {
    const columns = mapColumns(table.headers);
    for (const row of table.rows)
      if (!isBlank(row.cells) && !isRepeatHeader(row.cells, columns.headers)) raw.push({ row, columns });
  }
  const counts = new Map<string, number>();
  for (const { row, columns } of raw) {
    const sku = cellOf(row, columns, "sku");
    if (sku) counts.set(sku, (counts.get(sku) ?? 0) + 1);
  }
  return raw.map(({ row, columns }, index): MappedRow => {
    const sku = cellOf(row, columns, "sku"), title = cellOf(row, columns, "title");
    const currency = cellOf(row, columns, "currency").toUpperCase() || defaultCurrency;
    const found = new Map<string, string>(); // Map avoids __proto__/constructor collisions.
    let tooLong = sku.length > SKU_MAX || title.length > TITLE_MAX;
    for (const attr of columns.attributes) {
      const value = (row.cells[attr.index] ?? "").trim();
      if (!value) continue;
      if (value.length > ATTR_VALUE_MAX || found.size >= CATALOG_MAX_ATTRIBUTES) tooLong = true;
      else if (!found.has(attr.key)) found.set(attr.key, value);
    }
    const priceMinor = parsePrice(cellOf(row, columns, "price"), isActiveCurrencyCode(currency) ? currency : defaultCurrency);
    const invalid: IntakeInvalidReason | null =
      !sku ? "missing_key" : (counts.get(sku) ?? 0) > 1 ? "duplicate_key" : !title ? "missing_title"
      : priceMinor === null ? "bad_price" : !isActiveCurrencyCode(currency) ? "bad_currency"
      : tooLong ? "field_too_long" : null;
    const fields: CatalogFields | null = invalid === null ? {
      sku, title, description: cellOf(row, columns, "description"),
      priceMinor: priceMinor!, currency, attributes: Object.fromEntries(found), active: true,
    } : null;
    return { rowIndex: index + 1, pageNo: row.pageNo, bbox: row.bbox, snippet: row.snippet, cells: row.cells, invalid, fields };
  });
}

export interface LiveItem { readonly id: string; readonly revision: number; readonly fields: CatalogFields }
interface DiffRow {
  readonly rowIndex: number; readonly diffOp: IntakeDiffOp; readonly invalidReason: IntakeInvalidReason | null;
  readonly existingTargetId: string | null; readonly existingRevision: number | null;
  readonly proposed: CatalogFields | null; readonly current: CatalogFields | null;
  readonly changedFields: readonly CatalogFieldName[]; readonly cells: readonly string[];
  readonly pageNo: number; readonly bbox: Bbox; readonly snippet: string; readonly included: boolean;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

export function buildDiff(rows: readonly MappedRow[], live: ReadonlyMap<string, LiveItem>): DiffRow[] {
  return rows.map((row): DiffRow => {
    const base = { rowIndex: row.rowIndex, cells: row.cells, pageNo: row.pageNo, bbox: row.bbox, snippet: row.snippet };
    if (row.invalid !== null || row.fields === null) return {
      ...base, diffOp: "invalid", invalidReason: row.invalid ?? "missing_key",
      existingTargetId: null, existingRevision: null, proposed: null, current: null, changedFields: [], included: false,
    };
    const existing = live.get(row.fields.sku);
    if (!existing) return {
      ...base, diffOp: "insert", invalidReason: null,
      existingTargetId: null, existingRevision: null, proposed: row.fields, current: null, changedFields: [], included: true,
    };
    const changedFields = CATALOG_FIELD_NAMES.filter(
      (name) => canonicalJson(row.fields![name]) !== canonicalJson(existing.fields[name]));
    return {
      ...base, diffOp: changedFields.length === 0 ? "unchanged" : "update", invalidReason: null,
      existingTargetId: existing.id, existingRevision: existing.revision, proposed: row.fields,
      current: existing.fields, changedFields, included: changedFields.length > 0,
    };
  });
}

const shaJson = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
export const diffDigest = (rows: readonly DiffRow[]): string => shaJson(rows.map((r) => ({
  i: r.rowIndex, op: r.diffOp, reason: r.invalidReason, id: r.existingTargetId, rev: r.existingRevision,
  proposed: r.proposed, changed: r.changedFields, page: r.pageNo, bbox: r.bbox,
})));
export const resultDigest = (result: DoclingResult): string => shaJson(result);
export function countOps(rows: readonly DiffRow[]): Record<IntakeDiffOp, number> {
  const counts: Record<IntakeDiffOp, number> = { insert: 0, update: 0, unchanged: 0, invalid: 0 };
  for (const r of rows) counts[r.diffOp] += 1;
  return counts;
}
