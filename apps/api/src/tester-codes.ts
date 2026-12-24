// Owner-run tester codes (plans.md PL-29): make a batch, list, revoke. The codes go to a file only the operator can read,
// the addresses to the terminal of a dry run or a list; neither goes to a receipt.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { open, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve as resolvePath } from "node:path";
import { parseArgs } from "node:util";
import type { Pool } from "pg";
import {
  companyDailyBudgetMicros, contactEmailInputSchema, TESTER_CODE_ALPHABET, TESTER_CODE_LENGTH, TESTER_GRANT, uuidSchema,
} from "@zs/contracts";
import { eraseExpiredTesterEmails, issueTesterCodes, listTesterCodes, PLAN_GRANT_BY_MAX, revokeTesterCodes, testerCodeHash } from "@zs/core";
import { asService, DatabaseUnavailable } from "@zs/db";
import { describeError, describeHosted, refuser, type HostedDatabaseTarget } from "./hosted.js";
import { DryRunRollback, HOSTED_MODE_OPTIONS, parseEndFlag, parseHostedTarget, runDryRollback, runManagedFlow } from "./script-utils.js";

interface IssueRequest {
  readonly kind: "issue"; readonly batch: string; readonly expiresAt: Date; readonly emailsPath: string;
  readonly approvedBy: string; readonly by: string;
}
interface RevokeRequest { readonly kind: "revoke"; readonly which: { readonly batch: string } | { readonly ids: readonly string[] }; readonly by: string }
export type TesterCodesRequest = IssueRequest | RevokeRequest | { readonly kind: "list"; readonly batch?: string };
export type TesterCodesMode = { readonly mode: "dry-run" } | {
  readonly mode: "apply"; readonly receiptPath: string; readonly backupPath?: string;
  /** What a dry run printed and the owner approved, and where the codes go. */
  readonly issue?: { readonly digest: string; readonly codesPath: string };
};
export interface TesterCodesFlags { readonly request: TesterCodesRequest; readonly mode: TesterCodesMode }
export interface TesterCodesSummary {
  readonly action: "issued" | "revoked"; readonly by: string; readonly batch?: string; readonly approvedBy?: string;
  readonly expiresAt?: string; readonly codes: number; readonly mostModelCostUsd?: number; readonly digest?: string;
  readonly expiredEmailsErased?: number; readonly ids?: readonly string[]; readonly dryRun: boolean;
}
export interface TesterCodesDeps {
  readonly service: Pool; readonly target: Record<string, string>; readonly checkBackup?: (path: string) => Promise<object>;
  readonly clock: { now(): Date }; readonly log: (line: string) => void; readonly logError: (line: string) => void;
}

const refuse: (reason: string) => never = refuser("change tester codes");
/** The repository is public: neither an address nor a code may end up in it, in any checkout, or through a link. */
const inRepository = (path: string): boolean => {
  let at = path;
  while (!existsSync(at)) at = dirname(at);
  for (at = realpathSync(at); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return true;
    if (at === dirname(at)) return false;
  }
};
const FLAGS = {
  issue: { type: "boolean", default: false }, revoke: { type: "boolean", default: false }, list: { type: "boolean", default: false },
  batch: { type: "string" }, id: { type: "string", multiple: true }, emails: { type: "string" }, expires: { type: "string" },
  "approved-by": { type: "string" }, by: { type: "string" }, approve: { type: "string" }, codes: { type: "string" }, ...HOSTED_MODE_OPTIONS,
} as const;
type Flag = keyof typeof FLAGS;
const MODE_FLAGS = ["dry-run", "apply", "backup", "receipt"] as const;
const TAKES: Readonly<Record<TesterCodesRequest["kind"], readonly Flag[]>> = {
  issue: ["batch", "emails", "expires", "approved-by", "by", "approve", "codes", ...MODE_FLAGS],
  revoke: ["batch", "id", "by", ...MODE_FLAGS], list: ["batch"],
};

export function parseTesterCodesFlags(
  argv: readonly string[], options: { readonly hosted: boolean; readonly resolve: (path: string) => string },
): TesterCodesFlags {
  const { values: v } = parseArgs({ args: argv[0] === "--" ? argv.slice(1) : [...argv], options: FLAGS });
  const kinds = (["issue", "revoke", "list"] as const).filter((k) => v[k]), kind = kinds[0];
  if (kinds.length !== 1 || !kind) refuse("pass exactly one of --issue, --revoke or --list");
  for (const flag of Object.keys(v) as Flag[]) {
    if (flag !== kind && v[flag] !== undefined && v[flag] !== false && !TAKES[kind].includes(flag)) refuse(`--${flag} does not go with --${kind}`);
  }
  if (v.batch !== undefined && !/^[a-z0-9][a-z0-9-]{0,59}$/.test(v.batch)) refuse("--batch is 1 to 60 of a-z, 0-9 and -");
  if (kind === "list") return { request: { kind, ...(v.batch === undefined ? {} : { batch: v.batch }) }, mode: { mode: "dry-run" } };
  const name = (flag: "by" | "approved-by", why: string) => {
    const text = v[flag]?.trim() ?? "";
    return text.length >= 1 && text.length <= PLAN_GRANT_BY_MAX ? text : refuse(`pass --${flag} <name>, ${why}, 1 to ${PLAN_GRANT_BY_MAX} characters`);
  };
  const outside = (flag: "emails" | "codes") => {
    const path = options.resolve(v[flag] ?? refuse(`pass --${flag} <file>`));
    return inRepository(path) ? refuse(`--${flag} must be a file outside every git repository`) : path;
  };
  let request: IssueRequest | RevokeRequest;
  if (kind === "issue") {
    request = {
      kind, batch: v.batch ?? refuse("pass --batch <name>"), emailsPath: outside("emails"),
      expiresAt: parseEndFlag("--expires", v.expires ?? refuse("pass --expires <date>"), refuse),
      approvedBy: name("approved-by", "who approves the batch"), by: name("by", "who runs this"),
    };
  } else {
    const ids = (v.id ?? []).map((id) => { const p = uuidSchema.safeParse(id); return p.success ? p.data : refuse("--id is a code's row id"); });
    if ((ids.length > 0) === (v.batch !== undefined)) refuse("pass --batch <name> or one or more --id <uuid>");
    request = { kind, which: v.batch === undefined ? { ids } : { batch: v.batch }, by: name("by", "who runs this") };
  }
  if (v["dry-run"] === v.apply) refuse("pass exactly one of --dry-run or --apply");
  if (v["dry-run"]) {
    for (const f of ["backup", "receipt", "approve", "codes"] as const) if (v[f] !== undefined) refuse(`--${f} goes with --apply only`);
    return { request, mode: { mode: "dry-run" } };
  }
  if (!v.receipt || (options.hosted && !v.backup))
    refuse(options.hosted ? "--apply needs --backup <file> and --receipt <file>" : "--apply needs --receipt <file>");
  if (!options.hosted && v.backup !== undefined) refuse("--backup goes with the hosted script only");
  if (kind === "issue" && !/^[0-9a-f]{64}$/.test(v.approve ?? "")) refuse("--apply needs --approve <digest>, the digest a dry run printed");
  return { request, mode: {
    mode: "apply", receiptPath: options.resolve(v.receipt!), ...(options.hosted ? { backupPath: options.resolve(v.backup!) } : {}),
    ...(kind === "issue" ? { issue: { digest: v.approve!, codesPath: outside("codes") } } : {}),
  } };
}
export const parseHostedTesterCodesArgs = (
  argv: readonly string[], env: Readonly<Record<string, string | undefined>>,
): TesterCodesFlags & { readonly target: HostedDatabaseTarget } =>
  ({ ...parseTesterCodesFlags(argv, { hosted: true, resolve: resolvePath }), target: parseHostedTarget(env) });

/** One address on a line; empty lines and lines that start with # do not count. A refusal names the line, never the address. */
export function parseTesterEmails(text: string): string[] {
  const emails = new Set<string>();
  text.split(/\r?\n/).forEach((line, n) => {
    if (line.trim() === "" || line.trim().startsWith("#")) return;
    const email = contactEmailInputSchema.safeParse(line);
    if (!email.success) refuse(`line ${n + 1} of the addresses is not an email address`);
    if (emails.has(email.data)) refuse(`line ${n + 1} of the addresses repeats one`);
    emails.add(email.data);
  });
  return emails.size > 0 ? [...emails].sort() : refuse("the file of addresses is empty");
}
const newCode = () => [...randomBytes(TESTER_CODE_LENGTH)].map((b) => TESTER_CODE_ALPHABET[b % TESTER_CODE_ALPHABET.length]).join("");
/** The most one code can cost Zero Sum in model calls: the granted plan's company budget on each day of the grant (agents.md G-22). */
const COST_PER_CODE_USD = TESTER_GRANT.days * companyDailyBudgetMicros(TESTER_GRANT.plan) / 1_000_000;

export async function runTesterCodes(flags: TesterCodesFlags, deps: TesterCodesDeps): Promise<TesterCodesSummary | null> {
  const { request, mode } = flags, { service, clock } = deps;
  if (request.kind === "list") {
    const codes = await asService(service, (tx) => listTesterCodes(tx, { now: clock.now(), ...(request.batch ? { batch: request.batch } : {}) }));
    deps.log(JSON.stringify({ target: deps.target, codes: codes.map(({ codeHash: _hash, ...shown }) => shown) }, null, 2));
    return null;
  }
  const { by } = request, issueArgs = mode.mode === "apply" ? mode.issue : undefined;
  const emails = request.kind === "issue" ? parseTesterEmails(await readFile(request.emailsPath, "utf8")) : [];
  const made = emails.map((email) => { const code = newCode(); return { id: randomUUID(), email, code, codeHash: testerCodeHash(code) }; });
  let wroteCodes = false, revoked: readonly string[] = [];

  const issue = async (r: IssueRequest, dryRun: boolean): Promise<TesterCodesSummary> => {
    const facts = { batch: r.batch, expiresAt: r.expiresAt.toISOString(), approvedBy: r.approvedBy, codes: emails.length,
      mostModelCostUsd: emails.length * COST_PER_CODE_USD };
    const digest = createHash("sha256").update(JSON.stringify(["tester-codes", deps.target, facts, emails])).digest("hex");
    if (issueArgs && digest !== issueArgs.digest) refuse("this batch is not the one that was approved; make a new dry run and have it approved");
    return asService(service, async (tx) => {
      const now = clock.now(), kept = await eraseExpiredTesterEmails(tx, now);
      const { emailsErased } = await issueTesterCodes(tx, { ...r, now, codes: made });
      const summary = { action: "issued" as const, by, ...facts, digest, expiredEmailsErased: kept + emailsErased, dryRun };
      if (dryRun) throw new DryRunRollback(summary);
      // Before the commit: a batch whose codes were not written must not exist.
      const file = await open(issueArgs!.codesPath, "wx", 0o600);
      wroteCodes = true;
      try {
        await file.writeFile(["email,code,expires_at,id", ...made.map((m) =>
          [m.email, m.code.match(/.{4}/g)!.join("-"), facts.expiresAt, m.id].join(","))].join("\n") + "\n");
        await file.sync();
      } finally { await file.close(); }
      return { ...summary, ids: made.map((m) => m.id) };
    });
  };
  const revoke = (r: RevokeRequest, dryRun: boolean): Promise<TesterCodesSummary> => asService(service, async (tx) => {
    revoked = [];
    const now = clock.now(), ids = revoked = await revokeTesterCodes(tx, { which: r.which, by, now });
    if (ids.length === 0) refuse("this batch has no unused code");
    // Where no cron runs (preview), this is what erases old addresses.
    const summary = { action: "revoked" as const, by, codes: ids.length, ids, expiredEmailsErased: await eraseExpiredTesterEmails(tx, now), dryRun };
    if (dryRun) throw new DryRunRollback(summary);
    return summary;
  });
  /** Reads back whether the codes are as asked: all of them, none, or something between. */
  const stored = async (): Promise<boolean | "unknown"> => {
    const want = request.kind === "issue" ? made.map((m) => m.id) : revoked;
    if (want.length === 0) return false;
    const rows = await asService(service, (tx) => listTesterCodes(tx, { now: clock.now(), ids: want }));
    const good = rows.filter((row) => (request.kind === "revoke" ? row.state === "revoked" && row.email === null
      : row.batch === request.batch && row.expiresAt.getTime() === request.expiresAt.getTime()
        && made.some((m) => m.id === row.id && m.codeHash === row.codeHash && (m.email === row.email || row.state === "redeemed")))).length;
    return good === want.length ? true : good === 0 && (request.kind === "revoke" || rows.length === 0) ? false : "unknown";
  };
  const done = await runManagedFlow<TesterCodesSummary>(mode, {
    target: deps.target, initial: { by }, dryRunResult: "rolled back", clock, log: deps.log, logError: deps.logError,
    checkBackup: deps.checkBackup,
    execute: (dryRun) => runDryRollback(() => (request.kind === "issue" ? issue(request, dryRun) : revoke(request, dryRun))),
    verify: async () => { if (await stored() !== true) throw new Error("The codes read back do not match what was applied"); },
    finalize: async ({ receipt, phase, failure }) => {
      let committed: boolean | "unknown" = phase === "verify";
      if (phase === "apply") {
        // A lost answer: the commit may still land after this read, so "none stored" would prove nothing.
        const lost = failure instanceof DatabaseUnavailable && failure.reason === "commit_unknown";
        try { committed = (await stored()) || (lost ? "unknown" : false); } catch { committed = "unknown"; }
        // The file is ours, and it goes only when none of its codes was stored.
        if (committed === false && wroteCodes) {
          try { await rm(issueArgs!.codesPath, { force: true }); receipt.codesFileRemoved = true; }
          catch (error) { receipt.codesFileRemoved = `failed: ${describeError(error)}`; }
        }
      }
      return { committed, result: failure ? "failed" : "committed" };
    },
  });
  if (mode.mode === "dry-run" && request.kind === "issue") deps.log(JSON.stringify({ addresses: emails }, null, 2));
  return done;
}
export const runHostedTesterCodes = (
  config: ReturnType<typeof parseHostedTesterCodesArgs>, deps: Omit<TesterCodesDeps, "target">,
) => runTesterCodes(config, { ...deps, target: describeHosted(config.target) });
