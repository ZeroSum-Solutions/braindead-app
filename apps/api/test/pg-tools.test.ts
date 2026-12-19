import { describe, expect, it } from "vitest";
import { resolvePgTool } from "../src/pg-tools.js";

const layout = (dirs: Record<string, string[]>, files: string[], pathMajor: number | null = null) => ({
  pathMajor: () => pathMajor, listDir: (p: string) => dirs[p] ?? [], fileExists: (p: string) => files.includes(p),
});
const brew17 = { "/opt/homebrew/opt": ["postgresql@17"] };
const dump17 = ["/opt/homebrew/opt/postgresql@17/bin/pg_dump"];

describe("resolvePgTool", () => {
  it.each([
    ["pg_dump", { ...layout({ "/opt/homebrew/opt": ["postgresql@16", "postgresql@17", "postgresql", "openssl@3"] },
      ["/opt/homebrew/opt/postgresql@16/bin/pg_dump", ...dump17]) }, "/opt/homebrew/opt/postgresql@17/bin/pg_dump"],
    ["pg_restore", { ...layout({ "/usr/lib/postgresql": ["9", "17", "100"] },
      ["/usr/lib/postgresql/9/bin/pg_restore", "/usr/lib/postgresql/17/bin/pg_restore"]) }, "/usr/lib/postgresql/17/bin/pg_restore"],
    ["pg_dump", layout(brew17, dump17, 18), "pg_dump"],
    ["pg_dump", layout(brew17, dump17, 17), "/opt/homebrew/opt/postgresql@17/bin/pg_dump"],
    ["pg_dump", layout(brew17, dump17, 16), "/opt/homebrew/opt/postgresql@17/bin/pg_dump"],
    ["pg_dump", { explicit: "/x/pg_dump", ...layout({}, []) }, "/x/pg_dump"],
    ["pg_dump", layout(brew17, []), "pg_dump"],
  ] as const)("resolves %s case %#", (tool, opts, expected) => {
    expect(resolvePgTool(tool, opts)).toBe(expected);
  });
});
