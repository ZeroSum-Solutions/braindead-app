import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export type PgTool = "pg_dump" | "pg_restore" | "psql";
export interface ResolvePgToolOptions {
  readonly explicit?: string | undefined; readonly listDir?: (path: string) => readonly string[];
  readonly fileExists?: (path: string) => boolean; readonly pathMajor?: (tool: PgTool) => number | null;
}

const ROOTS: readonly [string, RegExp][] = [
  ["/opt/homebrew/opt", /^postgresql@\d+$/], ["/usr/local/opt", /^postgresql@\d+$/], ["/usr/lib/postgresql", /^\d+$/],
];
export const majorOf = (text: string, re: RegExp) => {
  const n = Number(re.exec(text)?.[1] ?? NaN);
  return Number.isInteger(n) ? n : null;
};
const pathMajorOf = (tool: PgTool) => {
  try { return majorOf(execFileSync(tool, ["--version"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }), /\(PostgreSQL\) (\d+)/); }
  catch { return null; }
};

/** Pick the highest-major pg_dump/pg_restore/psql across versioned installs and PATH. */
export function resolvePgTool(tool: PgTool, options: ResolvePgToolOptions = {}): string {
  if (options.explicit) return options.explicit;
  const listDir = options.listDir ?? ((p: string) => { try { return readdirSync(p); } catch { return []; } });
  const fileExists = options.fileExists ?? existsSync;
  const candidates = ROOTS.flatMap(([root, re]) => listDir(root).filter((n) => re.test(n))
    .map((n) => join(root, n, "bin", tool)).filter(fileExists)
    .map((path) => ({ path, major: majorOf(path, /(?:postgresql@|postgresql\/)(\d+)\//) ?? 0 })));
  const onPath = (options.pathMajor ?? pathMajorOf)(tool);
  if (onPath !== null) candidates.push({ path: tool, major: onPath });
  return candidates.sort((a, b) => b.major - a.major)[0]?.path ?? tool;
}
