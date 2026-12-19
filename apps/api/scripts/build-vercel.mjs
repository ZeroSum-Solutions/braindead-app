// Bundles Vercel ESM functions into .vercel/output for `api` (src/vercel.ts) or `worker` (crons + internal/shopify routes).
import { cp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { bundleOptions } from "./bundle-options.mjs";
import { CRON_SCHEDULE_VARIABLES } from "./worker-env.mjs";

const CRON_ENTRIES = [
  ["/cron/delivery", "../src/vercel-delivery.ts", "DELIVERY_CRON_SCHEDULE"],
  ["/cron/billing", "../src/vercel-billing.ts", "BILLING_CRON_SCHEDULE"],
  ["/cron/calendar", "../src/vercel-calendar.ts", "CALENDAR_CRON_SCHEDULE"],
  ["/cron/activepieces", "../src/vercel-activepieces.ts", "ACTIVEPIECES_CRON_SCHEDULE"],
  ["/cron/followup", "../src/vercel-followup.ts", "FOLLOWUP_CRON_SCHEDULE"],
  ["/cron/connections", "../src/vercel-connections.ts", "CONNECTIONS_CRON_SCHEDULE"],
  ["/cron/outreach", "../src/vercel-outreach.ts", "OUTREACH_CRON_SCHEDULE"],
  ["/cron/intake-sweep", "../src/vercel-intake-sweep.ts", "INTAKE_SWEEP_CRON_SCHEDULE"],
].map(([path, entry, scheduleVar]) => ({ path, entry, scheduleVar }));
const INTERNAL_ENTRIES = [
  ...["link", "complete", "cancel", "run", "disconnect"].map((op) => `/internal/connections/${op}`),
  ...["open", "create_hub", "redeem_claim", "sign_in", "claim_start", "claim_status", "claim_cancel", "claim_confirm", "orders"]
    .map((op) => `/internal/shopify/${op}`),
  "/webhooks/shopify",
].map((path) => ({ path, entry: "../src/vercel-connections.ts" }));

const [target, explicitOutput] = [process.argv[2], process.argv[3]];
if (target !== "api" && target !== "worker") throw new Error("Usage: node scripts/build-vercel.mjs <api|worker> [empty-output-dir]");
if (target === "api") {
  const left = CRON_SCHEDULE_VARIABLES.filter((name) => process.env[name] !== undefined);
  if (left.length > 0)
    throw new Error(`The api build has no crons, but ${left.join(", ")} ${left.length === 1 ? "is" : "are"} set. `
      + "Move the schedule to the workers project and delete the name from this project first "
      + '(apps/api/README.md, "Moving the crons out of a single project").');
}
if (explicitOutput) {
  const info = await stat(resolve(explicitOutput)).catch((e) => { if (e?.code === "ENOENT") return null; throw e; });
  if (info !== null && !info.isDirectory()) throw new Error(`${explicitOutput} exists and is not a directory`);
  if (info !== null && (await readdir(resolve(explicitOutput))).length > 0)
    throw new Error(`${explicitOutput} is not empty; pass a path that does not exist or an empty directory`);
}
const output = explicitOutput ? pathToFileURL(`${resolve(explicitOutput)}/`) : new URL("../.vercel/output/", import.meta.url);
const apiFn = new URL("functions/index.func/", output);
const crons = target === "api" ? [] : CRON_ENTRIES.map((c) => ({
  ...c, fn: new URL(`functions${c.path}.func/`, output), schedule: process.env[c.scheduleVar],
}));
for (const c of crons)
  if (c.schedule !== undefined && !/^[0-9*/,-]+( [0-9*/,-]+){4}$/.test(c.schedule))
    throw new Error(`${c.scheduleVar} must be a five-field cron expression`);
const internals = target === "api" ? [] : INTERNAL_ENTRIES.map((i) => ({ ...i, fn: new URL(`functions${i.path}.func/`, output) }));
const dirs = target === "api" ? [apiFn] : [...crons, ...internals].map((e) => e.fn);
if (!explicitOutput) await rm(output, { recursive: true, force: true });
await Promise.all(dirs.map((d) => mkdir(d, { recursive: true })));
const bundle = (entry, out) => build({
  ...bundleOptions(new URL(entry, import.meta.url).pathname), outfile: new URL("index.mjs", out).pathname,
});
if (target === "api") {
  await bundle("../src/vercel.ts", apiFn);
  await cp(new URL("../static/", import.meta.url), new URL("static/", apiFn), { recursive: true });
}
const bundled = new Map();
for (const e of [...crons, ...internals]) {
  const first = bundled.get(e.entry);
  if (first === undefined) { await bundle(e.entry, e.fn); bundled.set(e.entry, e.fn); }
  else await cp(new URL("index.mjs", first), new URL("index.mjs", e.fn));
}
const vcConfig = JSON.stringify({
  runtime: "nodejs24.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, maxDuration: 30,
}, null, 2);
await Promise.all(dirs.flatMap((d) => [
  writeFile(new URL(".vc-config.json", d), vcConfig),
  writeFile(new URL("package.json", d), JSON.stringify({ type: "module" })),
]));
const scheduled = crons.filter((c) => c.schedule).map(({ path, schedule }) => ({ path, schedule }));
await writeFile(new URL("config.json", output), JSON.stringify({
  version: 3,
  routes: target === "api" ? [{ src: "/(.*)", dest: "/index" }]
    : [...crons, ...internals].map(({ path }) => ({ src: `^${path}$`, dest: path })),
  ...(scheduled.length ? { crons: scheduled } : {}),
}, null, 2));
console.log(`Wrote ${explicitOutput ?? "apps/api/.vercel/output"} (${target})`);
