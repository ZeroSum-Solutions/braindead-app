// Entry point (hosted): back up a Supabase project via session pooler (port 5432) and pinned CA.
import { resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse } from "pg-connection-string";
import { takeBackup } from "../hosted-backup.js";
import { hostedPool } from "../hosted.js";
import { hostedTarget, runCli, sysClock } from "./cli-kit.js";

const { values } = parseArgs({ options: { out: { type: "string" } } });
if (!values.out) throw new Error("Pass --out <file>");
const target = hostedTarget("SERVICE_DATABASE_URL", "postgres");
if (target.port !== "5432") throw new Error("Refusing to run: back up through the session pooler, port 5432");
const url = parse(target.connectionString);
const pool = hostedPool(target, 1);
await runCli(async () => {
  const manifest = await takeBackup({
    pool,
    connection: { host: target.host, port: target.port, user: url.user ?? "", password: url.password ?? "", database: url.database ?? "" },
    rootCertFile: fileURLToPath(new URL("../../../../supabase/hosted/supabase-root-2021-ca.crt", import.meta.url)),
    projectRef: target.projectRef, out: resolve(values.out!), clock: sysClock,
    pgDump: process.env.PG_DUMP, searchPath: process.env.PATH,
  });
  console.log(JSON.stringify({ ...manifest, archive: resolve(values.out!), ledger: manifest.ledger.map((row) => row.name) }, null, 2));
}, () => pool.end());
