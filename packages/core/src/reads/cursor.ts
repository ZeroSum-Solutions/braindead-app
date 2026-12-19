// Keyset page cursors: sort key of the last row returned so concurrent inserts never skip/repeat rows.
import type { PageQuery } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { all } from "../crm/rows.js";
import { validationError } from "../edge/errors.js";
import { page } from "./page.js";

export type CursorKind =
  | "contacts.recent" | "contacts.name" | "deals.recent" | "bookings.start" | "intake.recent"
  | "inbox.recent" | "approvals.recent" | "agents.runs" | "actions.recent" | "outreach.prospects";
export type CursorKey = readonly [value: string, id: string];

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MICROS = /^-?[0-9]{1,18}$/;
const MIN_MICROS = -210_866_803_200_000_000n; // Postgres timestamptz lower bound (4713 BC).
const inRange = (value: string) => MICROS.test(value) && BigInt(value) >= MIN_MICROS;
const invalid = (path: string, message: string) => validationError("Invalid query", [{ path: [path], message }]);

export const encodeCursor = (kind: CursorKind, key: CursorKey): string =>
  Buffer.from(JSON.stringify([kind, ...key]), "utf8").toString("base64url");

export function decodeCursor(kind: CursorKind, query: { cursor?: string | undefined; offset: number }): CursorKey | null {
  if (query.cursor === undefined) return null;
  if (query.offset !== 0) throw invalid("offset", "Use cursor or offset, not both");
  let value: unknown;
  try { value = JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8")); }
  catch { throw invalid("cursor", "Not a cursor for this list"); }
  if (!Array.isArray(value) || value.length !== 3 || value[0] !== kind)
    throw invalid("cursor", "Not a cursor for this list");
  const [, sortValue, id] = value as unknown[];
  const textKey = kind === "contacts.name" || kind === "outreach.prospects";
  const valid = typeof sortValue === "string" && typeof id === "string" && ID.test(id)
    && (textKey ? sortValue.length <= 1000 && !sortValue.includes("\0") : inRange(sortValue));
  if (!valid) throw invalid("cursor", "Not a cursor for this list");
  return [sortValue, id];
}

export const microsToTimestamp = (param: string) => `('epoch'::timestamptz + ${param}::bigint * interval '1 microsecond')`;
export const timestampToMicros = (column: string) => `((extract(epoch FROM ${column}) * 1000000)::numeric(30,0))::text`;
/** Mixed-direction keyset comparison (spelled out rather than row comparison). */
export const cursorAfter = (col: string, dir: "asc" | "desc", v: string, id: string, alias = "") =>
  `(${alias}${col} ${dir === "desc" ? "<" : ">"} ${v} OR (${alias}${col} = ${v} AND ${alias}id > ${id}::uuid))`;
export const pageWithCursor = <Row extends { id: string; sort_value: string }, Item = Row>(
  rows: readonly Row[], query: PageQuery, kind: CursorKind, map: (row: Row) => Item = (r) => r as unknown as Item,
) => page(rows.map(map), query, (index) => encodeCursor(kind, [rows[index]!.sort_value, rows[index]!.id]));
export const indexBy = async <Row extends object>(
  tx: Transaction, ids: readonly string[], sql: string, tenantId: string, keyOf: (row: Row) => string,
): Promise<Map<string, Row>> => ids.length === 0 ? new Map()
  : new Map((await all<Row>(tx, sql, [tenantId, ids])).map((r) => [keyOf(r), r]));
