// Entry point (hosted): seed Halden & Rowe demo tenant; prints hosted provisioning nextSteps.
import { randomUUID } from "node:crypto";
import process from "node:process";
import { describeHosted } from "../hosted.js";
import { assertNoHostedSeedArgs, seedHostedDemo } from "../seed/demo.js";
import { hostedTarget, sysClock } from "./cli-kit.js";

assertNoHostedSeedArgs(process.argv.slice(2));
const service = hostedTarget("SERVICE_DATABASE_URL", "postgres");
const runtime = hostedTarget("RUNTIME_DATABASE_URL", "zs_runtime");
const summary = await seedHostedDemo({ service, runtime, clock: sysClock, generateId: randomUUID });
console.log(JSON.stringify({ ...summary, target: describeHosted(runtime) }, null, 2));
