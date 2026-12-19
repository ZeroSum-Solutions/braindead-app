// Keeps the API Vercel project free of worker-only secrets and build outputs (R-9, S-8, G-3, W-14, G-13).
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, transform } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
import { bundleOptions } from "../scripts/bundle-options.mjs";
import { CRON_SCHEDULE_VARIABLES, WORKER_ONLY_ENV } from "../scripts/worker-env.mjs";

const API_DIR = fileURLToPath(new URL("..", import.meta.url));
const slash = (p: string) => p.replaceAll("\\", "/");
const WORKER_ONLY_SOURCES = [
  /\/apps\/api\/src\/vercel-[a-z-]+\.ts$/,
  new RegExp("/apps/api/src/(delivery|billing|calendar|activepieces|followup|enrichment|images|connections|outreach|intake-sweep)"
    + "/(start|config|cron|runner|internal)\\.ts$"),
  /\/apps\/api\/src\/scripts\//,
];
const ENV_DUMPS = [/Object\s*\.\s*(keys|entries|values)\s*\(\s*process\s*\.\s*env\b/, /\.\.\.\s*process\s*\.\s*env\b/];
const stripComments = async (code: string) =>
  (await transform(code, { loader: "js", format: "esm", minifyWhitespace: true, legalComments: "none" })).code;
const namedIn = (text: string) => WORKER_ONLY_ENV.filter((name) => new RegExp(`\\b${name}\\b`).test(text));
async function bundleEntry(entry: string) {
  const result = await build({
    ...bundleOptions(join(API_DIR, "src", entry)), absWorkingDir: API_DIR,
    write: false, outfile: "bundle.mjs", metafile: true, minifyWhitespace: true,
  });
  return {
    text: result.outputFiles[0]!.text,
    inputs: Object.keys(Object.values(result.metafile.outputs)[0]!.inputs).map((p) => slash(join(API_DIR, p))),
  };
}

describe("worker-only list & API/worker bundles", () => {
  it("lists unique vars including schedules, all documented in README", async () => {
    expect(new Set(WORKER_ONLY_ENV).size).toBe(WORKER_ONLY_ENV.length);
    for (const name of CRON_SCHEDULE_VARIABLES) expect(WORKER_ONLY_ENV).toContain(name);
    const readme = await readFile(join(API_DIR, "README.md"), "utf8");
    expect(WORKER_ONLY_ENV.filter((name) => !readme.includes(`\`${name}\``))).toEqual([]);
  });
  it("vercel.ts names no worker-only var, no _TOKEN_PRIVATE_KEY, no env dump, no worker sources", async () => {
    const { text, inputs } = await bundleEntry("vercel.ts");
    expect([namedIn(text), /_TOKEN_PRIVATE_KEY/.test(text), ENV_DUMPS.filter((re) => re.test(text)).map(String),
      inputs.filter((p) => WORKER_ONLY_SOURCES.some((re) => re.test(p)))]).toEqual([[], false, [], []]);
  }, 60_000);
  it.each(["vercel-delivery.ts", "vercel-billing.ts", "vercel-calendar.ts", "vercel-activepieces.ts",
    "vercel-followup.ts", "vercel-connections.ts", "vercel-outreach.ts", "vercel-intake-sweep.ts"])(
    "%s bundles no API app", async (entry) => {
      const { inputs } = await bundleEntry(entry);
      expect(inputs.filter((p) => /\/src\/(app|server|vercel)\.ts$/.test(p))).toEqual([]);
    }, 60_000);
});

describe("build-vercel.mjs", () => {
  const dirs: string[] = [];
  afterAll(async () => { await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });
  const noSchedules = Object.fromEntries(Object.entries(process.env).filter(([n]) => !CRON_SCHEDULE_VARIABLES.includes(n)));
  const allSchedules = {
    DELIVERY_CRON_SCHEDULE: "*/5 * * * *", BILLING_CRON_SCHEDULE: "*/5 * * * *", CALENDAR_CRON_SCHEDULE: "*/5 * * * *",
    ACTIVEPIECES_CRON_SCHEDULE: "*/5 * * * *", FOLLOWUP_CRON_SCHEDULE: "0 * * * *", CONNECTIONS_CRON_SCHEDULE: "*/10 * * * *",
    OUTREACH_CRON_SCHEDULE: "*/5 * * * *", INTAKE_SWEEP_CRON_SCHEDULE: "17 3 * * *",
  };
  const freshDir = async () => { const d = await mkdtemp(join(tmpdir(), "zs-vercel-")); dirs.push(d); return d; };
  const runScript = (target: string, dir: string, schedules: Record<string, string>) =>
    spawnSync(process.execPath, ["scripts/build-vercel.mjs", target, dir],
      { cwd: API_DIR, encoding: "utf8", env: { ...noSchedules, ...schedules } });
  const buildOut = async (target: string, schedules: Record<string, string>) => {
    const dir = await freshDir();
    const res = runScript(target, dir, schedules);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`Wrote ${dir} (${target})`);
    return {
      dir,
      config: JSON.parse(await readFile(join(dir, "config.json"), "utf8")) as { routes: { src: string; dest: string }[]; crons?: unknown },
      functions: (await readdir(join(dir, "functions"), { recursive: true })).map(slash).filter((p) => p.endsWith(".func")).sort(),
    };
  };

  it("api emits one clean index.func with static dir and no worker vars or env dump", async () => {
    const { dir, config, functions } = await buildOut("api", {});
    expect([functions, config.crons, config.routes]).toEqual([["index.func"], undefined, [{ src: "/(.*)", dest: "/index" }]]);
    expect((await stat(join(dir, "functions", "index.func", "static"))).isDirectory()).toBe(true);
    const emitted = await stripComments(await readFile(join(dir, "functions", "index.func", "index.mjs"), "utf8"));
    expect([namedIn(emitted), ENV_DUMPS.filter((re) => re.test(emitted)).map(String)]).toEqual([[], []]);
  }, 60_000);
  it.each(CRON_SCHEDULE_VARIABLES)("api fails when %s is set", async (name) => {
    const dir = await freshDir();
    const res = runScript("api", dir, { [name]: "*/5 * * * *" });
    expect([res.status !== 0, res.stderr.includes(name), res.stderr.includes("no crons"), await readdir(dir)])
      .toEqual([true, true, true, []]);
  });
  it("worker emits anchored cron + internal + webhook functions, optional crons, and refuses bad inputs", async () => {
    const { dir, config, functions } = await buildOut("worker", allSchedules);
    const cronNames = ["activepieces", "billing", "calendar", "connections", "delivery", "followup", "intake-sweep", "outreach"]
      .map((n) => `cron/${n}`);
    const internal = [
      ...["cancel", "complete", "disconnect", "link", "run"].map((n) => `internal/connections/${n}`),
      ...["open", "create_hub", "redeem_claim", "sign_in", "claim_start", "claim_status", "claim_cancel", "claim_confirm", "orders"]
        .map((n) => `internal/shopify/${n}`),
      "webhooks/shopify",
    ];
    const all = [...cronNames, ...internal];
    expect([functions, config.routes.map((r) => r.src).sort(), config.routes.map((r) => r.dest).sort()])
      .toEqual([all.map((n) => `${n}.func`).sort(), all.map((n) => `^/${n}$`).sort(), all.map((n) => `/${n}`).sort()]);
    for (const r of config.routes) {
      expect(new RegExp(r.src).test(r.dest)).toBe(true);
      for (const bad of [`${r.dest}/x`, `${r.dest}x`, `/api${r.dest}`, "/", "/v1/clients"]) expect(new RegExp(r.src).test(bad)).toBe(false);
    }
    expect(config.crons).toEqual([
      { path: "/cron/delivery", schedule: "*/5 * * * *" }, { path: "/cron/billing", schedule: "*/5 * * * *" },
      { path: "/cron/calendar", schedule: "*/5 * * * *" }, { path: "/cron/activepieces", schedule: "*/5 * * * *" },
      { path: "/cron/followup", schedule: "0 * * * *" }, { path: "/cron/connections", schedule: "*/10 * * * *" },
      { path: "/cron/outreach", schedule: "*/5 * * * *" }, { path: "/cron/intake-sweep", schedule: "17 3 * * *" },
    ]);
    await expect(stat(join(dir, "functions", "index.func"))).rejects.toThrow();
    await expect(stat(join(dir, "functions", "cron", "delivery.func", "static"))).rejects.toThrow();

    const bare = await buildOut("worker", {});
    expect([bare.functions.length, bare.config.crons]).toEqual([23, undefined]);
    const badSched = runScript("worker", await freshDir(), { ACTIVEPIECES_CRON_SCHEDULE: "every five minutes" });
    expect([badSched.status !== 0, badSched.stderr.includes("ACTIVEPIECES_CRON_SCHEDULE")]).toEqual([true, true]);
    expect(spawnSync(process.execPath, ["scripts/build-vercel.mjs", "both"], { cwd: API_DIR, encoding: "utf8" }).status).not.toBe(0);

    const nonEmpty = await freshDir();
    await mkdir(join(nonEmpty, "sub"));
    await writeFile(join(nonEmpty, "keep.txt"), "mine");
    await writeFile(join(nonEmpty, "sub", "deep.txt"), "mine too");
    for (const t of ["api", "worker"]) {
      const r = runScript(t, nonEmpty, {});
      expect([r.status !== 0, r.stderr.includes("is not empty")]).toEqual([true, true]);
    }
    expect([await readFile(join(nonEmpty, "keep.txt"), "utf8"), await readFile(join(nonEmpty, "sub", "deep.txt"), "utf8")])
      .toEqual(["mine", "mine too"]);

    const fileParent = await freshDir();
    await writeFile(join(fileParent, "file"), "x");
    const asFile = runScript("worker", join(fileParent, "file"), {});
    expect([asFile.status !== 0, asFile.stderr.includes("not a directory"), await readFile(join(fileParent, "file"), "utf8")])
      .toEqual([true, true, "x"]);
    const missing = runScript("worker", join(fileParent, "new", "out"), {});
    expect(missing.status, missing.stderr).toBe(0);
    expect((await stat(join(fileParent, "new", "out", "config.json"))).isFile()).toBe(true);
  }, 180_000);
});
