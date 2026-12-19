// Guards U3 A-8/A-9: theme token `inset` must not hijack `ring-inset` color.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "tailwindcss";
import { describe, expect, it } from "vitest";

const app = fileURLToPath(new URL("../src/app/", import.meta.url));
const require = createRequire(import.meta.url);
const rules = (css: string, name: string) =>
  [...css.matchAll(new RegExp(`\\.${name.replace(/[:[\]]/g, "\\\\$&")} \\{([^}]*)\\}`, "g"))].map((m) => m[1]!);

describe("Tailwind utilities", () => { it("ring-inset only moves the ring inside; the ring keeps its own colour", async () => {
    const compiler = await compile(readFileSync(`${app}globals.css`, "utf8"), { base: app,
      loadStylesheet: async (id: string, base: string) => {
        const file = id === "tailwindcss" ? require.resolve("tailwindcss/index.css") : resolve(base, id);
        return { path: file, base: dirname(file), content: readFileSync(file, "utf8") };
      }, });
    const css = compiler.build(["ring-inset", "ring-border-strong", "bg-inset"]);
    expect(rules(css, "ring-inset").join("")).toContain("--tw-ring-inset: inset");
    expect(rules(css, "ring-inset").join("")).not.toContain("--tw-ring-color");
    expect(rules(css, "bg-inset").join("")).toContain("background-color: var(--inset)");
  });
});
