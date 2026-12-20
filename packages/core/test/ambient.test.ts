import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { expect, it } from "vitest";

const PATTERNS = [
  /\bnew\s+Date\s*(?:\(\s*\)|(?=$|[;\n]))/, /\bDate\s*\.\s*now\b/, /\bDate\s*\[\s*['"]now['"]\s*\]/,
  /\{[^}]*\bnow\b[^}]*\}\s*=\s*Date\b/, /\bprocess\b/, /\bperformance\b/, /\brandomUUID\b/,
];
function ambientAccess(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  const violations = PATTERNS.filter((p) => p.test(code)).map((p) => p.source);
  if (/\bDate\s*\(/.test(code.replace(/\bnew\s+Date\b/g, "InjectedDate"))) violations.push("Date() call");
  return violations;
}

it.each([
  "Date.now()", "new Date()", "Date()", "Date('2026-10-17')", "performance.now()", "process.env", "const { env } = process",
  "import runtime from 'node:process'; runtime.env", "import { env } from 'process'", "crypto.randomUUID()", "crypto['randomUUID']()",
  "import { randomUUID as mint } from 'node:crypto'; mint()", "Date['now']()", "const { now: clock } = Date; clock()",
])("detects ambient state in source: %s", (source) => expect(ambientAccess(source).length).toBeGreaterThan(0));

it("allows injected dates and ignores comments", () => {
  expect(ambientAccess("const now = new Date(clock.now().getTime()); // process.env\n")).toEqual([]);
});

it("keeps ambient clocks, randomness and environment out of all core source", async () => {
  const violations: string[] = [];
  const visit = async (path: string) => {
    for (const item of await readdir(path, { withFileTypes: true })) {
      const file = join(path, item.name);
      if (item.isDirectory()) await visit(file);
      else if (/\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/.test(file)) {
        violations.push(...ambientAccess(await readFile(file, "utf8")).map((v) => `${file}: ${v}`));
      }
    }
  };
  await visit(fileURLToPath(new URL("../src", import.meta.url)));
  expect(violations).toEqual([]);
});
