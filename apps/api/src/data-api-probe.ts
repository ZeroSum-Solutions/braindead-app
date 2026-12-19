// check:hosted's PostgREST denial probe with missing-RPC positive controls.
import { readdir, readFile } from "node:fs/promises";

export interface DataApiTable { readonly schema: string; readonly name: string }
export const DATA_API_OPERATIONS = ["select", "insert", "update", "delete"] as const;
export type DataApiOperation = (typeof DATA_API_OPERATIONS)[number];
export interface DataApiReply { readonly status: number; readonly rows: number | null; readonly code: string | null }
export interface DataApiVerdict {
  readonly denied: boolean;
  readonly reason: "refused" | "empty" | "rows returned" | "write accepted" | "credentials rejected" | "unexpected reply";
}
export interface DataApiContext { readonly supabaseUrl: string; readonly anonKey: string; readonly tenantA: string; readonly tenantB: string }
export interface DataApiProbeOptions extends DataApiContext {
  readonly fetch: typeof fetch; readonly userToken: string; readonly tables: readonly DataApiTable[];
  readonly missingFromCatalog?: readonly string[]; readonly generateId: () => string;
}

const TABLE = new RegExp(
  "\\bCREATE\\s+(?:UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?"
  + "(?:\"?([a-z_][a-z0-9_]*)\"?\\s*\\.\\s*)?\"?([a-z_][a-z0-9_]*)\"?"
  + "(?=\\s*\\(|\\s+(?:PARTITION|AS|OF)\\b)", "gi",
);
const CREDENTIAL_CODES = new Set(["PGRST300", "PGRST301", "PGRST302", "PGRST303"]);
const REFUSALS: Readonly<Record<string, readonly number[]>> = { "42501": [401, 403], PGRST106: [406], PGRST205: [404], "42P01": [404] };
const tableKey = (t: DataApiTable) => `${t.schema}.${t.name}`;
const uniqueTables = (ts: readonly DataApiTable[]) =>
  [...new Map(ts.map((t) => [tableKey(t), t])).values()].sort((a, b) => tableKey(a).localeCompare(tableKey(b)));
const headersFor = (bearer: string, ctx: DataApiContext, extra: Record<string, string>) =>
  ({ apikey: ctx.anonKey, Authorization: `Bearer ${bearer}`, Accept: "application/json", ...extra });
const rpcHeaders = (bearer: string, ctx: DataApiContext) =>
  headersFor(bearer, ctx, { "Content-Type": "application/json", "Content-Profile": "public", "Accept-Profile": "public" });
const describeReply = (r: DataApiReply, reason: string) => `${r.status} ${r.code ?? (r.rows === null ? "-" : `${r.rows} rows`)}: ${reason}`;

export function tablesInMigrations(sqlTexts: readonly string[]): DataApiTable[] {
  const found: DataApiTable[] = [];
  for (const sql of sqlTexts) {
    const code = sql.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of code.matchAll(TABLE)) found.push({ schema: (m[1] ?? "public").toLowerCase(), name: m[2]!.toLowerCase() });
  }
  return uniqueTables(found);
}
export async function readMigrationTables(directory: URL): Promise<DataApiTable[]> {
  const files = (await readdir(directory)).filter((n) => n.endsWith(".sql")).sort();
  return tablesInMigrations(await Promise.all(files.map((n) => readFile(new URL(n, directory), "utf8"))));
}
export function tablesToProbe(fromMigrations: readonly DataApiTable[], fromCatalog: readonly DataApiTable[]) {
  const catalog = new Set(fromCatalog.map(tableKey));
  return {
    tables: uniqueTables([...fromMigrations, ...fromCatalog]),
    missingFromCatalog: fromMigrations.filter((t) => !catalog.has(tableKey(t))).map(tableKey),
  };
}

export function dataApiRequest(table: DataApiTable, op: DataApiOperation, bearer: string, ctx: DataApiContext): { url: string; init: RequestInit } {
  const base = `${ctx.supabaseUrl}/rest/v1/${encodeURIComponent(table.name)}`;
  if (op === "select") return { url: `${base}?select=*&limit=5`, init: { method: "GET", headers: headersFor(bearer, ctx, { "Accept-Profile": table.schema }) } };
  const headers = headersFor(bearer, ctx, { "Content-Profile": table.schema, "Content-Type": "application/json", Prefer: "return=representation" });
  const eq = (id: string) => `tenant_id=eq.${encodeURIComponent(id)}`;
  const spec: Record<Exclude<DataApiOperation, "select">, { url: string; method: string; body?: string }> = {
    insert: { url: base, method: "POST", body: JSON.stringify({ tenant_id: ctx.tenantB }) },
    update: { url: `${base}?${eq(ctx.tenantA)}`, method: "PATCH", body: JSON.stringify({ tenant_id: ctx.tenantA }) },
    delete: { url: `${base}?${eq(ctx.tenantB)}`, method: "DELETE" },
  };
  const { url, method, body } = spec[op];
  return { url, init: { method, headers, ...(body === undefined ? {} : { body }) } };
}

export const credentialsRejected = (r: DataApiReply): boolean => CREDENTIAL_CODES.has(r.code ?? "") || (r.status === 401 && r.code !== "42501");

export function evaluateDataApiReply(op: DataApiOperation | "rpc", r: DataApiReply): DataApiVerdict {
  if (credentialsRejected(r)) return { denied: false, reason: "credentials rejected" };
  if (REFUSALS[r.code ?? ""]?.includes(r.status)) return { denied: true, reason: "refused" };
  if (r.status >= 200 && r.status < 300) {
    if (op === "insert" || op === "rpc") return { denied: false, reason: "write accepted" };
    if (r.status === 200 && r.rows === 0) return { denied: true, reason: "empty" };
    if (r.rows !== null && r.rows > 0) return { denied: false, reason: "rows returned" };
  }
  return { denied: false, reason: "unexpected reply" };
}

export const actionRpcRequest = (bearer: string, ctx: DataApiContext, id: () => string): { url: string; init: RequestInit } => ({
  url: `${ctx.supabaseUrl}/rest/v1/rpc/record_action_and_event`,
  init: {
    method: "POST", headers: rpcHeaders(bearer, ctx),
    body: JSON.stringify({
      p_tenant: ctx.tenantA, p_id: id(), p_actor: id(), p_type: "x", p_target: { tenantId: ctx.tenantA, id: id() },
      p_payload: {}, p_approval: { tenantId: ctx.tenantA, id: id() }, p_key: id(), p_result: {},
      p_created_at: "2026-01-01T00:00:00.000Z", p_event_id: id(), p_event_type: "x", p_event_payload: {},
    }),
  },
});
export const controlRequest = (bearer: string, ctx: DataApiContext, id: () => string): { url: string; init: RequestInit } => ({
  url: `${ctx.supabaseUrl}/rest/v1/rpc/zs_probe_missing_${id().replaceAll("-", "")}`,
  init: { method: "POST", headers: rpcHeaders(bearer, ctx), body: "{}" },
});
export function evaluateControlReply(r: DataApiReply): { accepted: boolean; reason: string } {
  if (credentialsRejected(r)) return { accepted: false, reason: "credentials rejected" };
  return (r.status === 404 && r.code === "PGRST202") || (r.status === 406 && r.code === "PGRST106")
    ? { accepted: true, reason: "token accepted" } : { accepted: false, reason: "unexpected reply" };
}
export async function sendDataApiRequest(doFetch: typeof fetch, req: { url: string; init: RequestInit }): Promise<DataApiReply> {
  const res = await doFetch(req.url, { ...req.init, redirect: "error", signal: AbortSignal.timeout(10_000) });
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
  return { status: res.status, rows: Array.isArray(body) ? body.length : null, code: typeof body?.code === "string" ? body.code : null };
}

type Caller = "anon" | "authenticated";
export async function runDataApiProbes(opts: DataApiProbeOptions) {
  const callers: [Caller, string][] = [["anon", opts.anonKey], ["authenticated", opts.userToken]];
  const failures: string[] = [];
  const check = async (req: { url: string; init: RequestInit }, evalFn: (r: DataApiReply) => { ok: boolean; reason: string }, label: string) => {
    const reply = await sendDataApiRequest(opts.fetch, req).catch((): DataApiReply => ({ status: 0, rows: null, code: null }));
    const { ok, reason } = evalFn(reply);
    const desc = describeReply(reply, reason);
    if (!ok) failures.push(label.replace("%s", desc));
    return desc;
  };
  const control = {} as Record<Caller, string>;
  const actionRpc = {} as Record<Caller, string>;
  for (const [c, b] of callers) {
    control[c] = await check(controlRequest(b, opts, opts.generateId), (r) => {
      const v = evaluateControlReply(r); return { ok: v.accepted, reason: v.reason };
    }, `${c} control: the Data API did not accept the token (%s)`);
    actionRpc[c] = await check(actionRpcRequest(b, opts, opts.generateId), (r) => {
      const v = evaluateDataApiReply("rpc", r); return { ok: v.denied, reason: v.reason };
    }, `${c} rpc public.record_action_and_event (%s)`);
  }
  const tables: Record<string, Record<Caller, Record<DataApiOperation, string>>> = {};
  for (const table of opts.tables) {
    const row = {} as Record<Caller, Record<DataApiOperation, string>>;
    for (const [c, b] of callers) {
      const res = {} as Record<DataApiOperation, string>;
      for (const op of DATA_API_OPERATIONS)
        res[op] = await check(dataApiRequest(table, op, b, opts), (r) => {
          const v = evaluateDataApiReply(op, r); return { ok: v.denied, reason: v.reason };
        }, `${c} ${op} ${tableKey(table)} (%s)`);
      row[c] = res;
    }
    tables[tableKey(table)] = row;
  }
  const missing = opts.missingFromCatalog ?? [];
  return {
    ok: opts.tables.length > 0 && failures.length === 0 && missing.length === 0,
    detail: { probed: opts.tables.length, failures, missingFromCatalog: missing, control, actionRpc, tables },
  };
}
