// Image worker env (image-port.md IM-7, IM-17, IM-21). Never reads process.env.
import { z } from "zod";
import { parseImageEnv, type ImageEnv } from "../config.js";
import { int, problems } from "../env-schema.js";
import { assertPinnedTls, caCertSchema, r2Fields, r2From } from "../delivery/worker-kit.js";

const onSchema = z.object({
  IMAGE_DATABASE_URL: z.string().min(1),
  IMAGE_SERVICE_DATABASE_URL: z.string().min(1),
  DATABASE_CA_CERT: caCertSchema,
  ...r2Fields,
  IMAGE_INTERVAL_MS: int(1_000, 3_600_000).default(15_000),
});

export interface ImageRunnerEnv {
  readonly runtimeDatabaseUrl: string;
  readonly serviceDatabaseUrl: string;
  readonly databaseCaCert: string | undefined;
  readonly r2: { readonly endpoint: string; readonly bucket: string; readonly accessKeyId: string; readonly secretAccessKey: string };
  readonly intervalMs: number;
  readonly images: ImageEnv;
}

export function parseImageRunnerEnv(env: Readonly<Record<string, string | undefined>>): ImageRunnerEnv | null {
  if (env.IMAGE_WORKER !== "on") return null;
  const parsed = onSchema.safeParse(env);
  if (!parsed.success) throw new Error(`Invalid environment: ${problems(parsed.error)}`);
  const d = parsed.data;
  assertPinnedTls("IMAGE_DATABASE_URL", d.IMAGE_DATABASE_URL, d.DATABASE_CA_CERT);
  assertPinnedTls("IMAGE_SERVICE_DATABASE_URL", d.IMAGE_SERVICE_DATABASE_URL, d.DATABASE_CA_CERT);
  const images = parseImageEnv(env, d.IMAGE_DATABASE_URL);
  if (images === null) throw new Error("Invalid environment: IMAGE_WORKER=on needs IMAGE_ADAPTER");
  return {
    runtimeDatabaseUrl: d.IMAGE_DATABASE_URL, serviceDatabaseUrl: d.IMAGE_SERVICE_DATABASE_URL,
    databaseCaCert: d.DATABASE_CA_CERT, r2: r2From(d), intervalMs: d.IMAGE_INTERVAL_MS, images,
  };
}
