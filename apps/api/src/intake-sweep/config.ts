// Document intake sweep env (document-intake.md DL-16). Never reads process.env.
import { z } from "zod";
import { int } from "../env-schema.js";
import { assertPinnedTls, caCertSchema, parseCronSwitch, r2Fields, r2From } from "../delivery/worker-kit.js";

const onSchema = z.object({
  INTAKE_SWEEP_DATABASE_URL: z.string().min(1),
  INTAKE_SWEEP_SERVICE_DATABASE_URL: z.string().min(1),
  DATABASE_CA_CERT: caCertSchema,
  ...r2Fields,
  INTAKE_SWEEP_BATCH: int(1, 200).default(50),
  INTAKE_SWEEP_RUN_BUDGET_MS: int(1000, 15_000).default(10_000),
});

export interface IntakeSweepRunnerEnv {
  readonly runtimeDatabaseUrl: string;
  readonly serviceDatabaseUrl: string;
  readonly databaseCaCert: string | undefined;
  readonly r2: { readonly endpoint: string; readonly bucket: string; readonly accessKeyId: string; readonly secretAccessKey: string };
  readonly batch: number;
  readonly runBudgetMs: number;
}
export interface IntakeSweepEnv {
  readonly runner: IntakeSweepRunnerEnv | null;
  readonly cronSecret: string | null;
}

export const parseIntakeSweepEnv = (env: Readonly<Record<string, string | undefined>>): IntakeSweepEnv =>
  parseCronSwitch(env, "INTAKE_SWEEP_WORKER", onSchema, (d) => {
    assertPinnedTls("INTAKE_SWEEP_DATABASE_URL", d.INTAKE_SWEEP_DATABASE_URL, d.DATABASE_CA_CERT);
    assertPinnedTls("INTAKE_SWEEP_SERVICE_DATABASE_URL", d.INTAKE_SWEEP_SERVICE_DATABASE_URL, d.DATABASE_CA_CERT);
    return {
      runtimeDatabaseUrl: d.INTAKE_SWEEP_DATABASE_URL, serviceDatabaseUrl: d.INTAKE_SWEEP_SERVICE_DATABASE_URL,
      databaseCaCert: d.DATABASE_CA_CERT, r2: r2From(d), batch: d.INTAKE_SWEEP_BATCH, runBudgetMs: d.INTAKE_SWEEP_RUN_BUDGET_MS,
    };
  });
