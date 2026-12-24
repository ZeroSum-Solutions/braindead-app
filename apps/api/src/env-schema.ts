// Leaf module shared by API and runner env parsers (zod + pg-connection-string only, no worker env names).
import { parse } from "pg-connection-string";
import { z } from "zod";

export const LOOPBACK: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "localhost"]);
export const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
export const switchSchema = z.enum(["on", "off"]).default("off");
/** Vercel sets VERCEL_ENV itself, so a variable copied to the wrong target cannot change it. */
export const isProductionDeployment = (env: Readonly<Record<string, string | undefined>>) => env.VERCEL_ENV === "production";
export const problems = (error: z.ZodError) =>
  error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");

/** Parse a Postgres URL's effective host (lower-cased), returning null on invalid URL. */
export const pgHostOf = (url: string): string | null => {
  try { return (parse(url).host ?? "").toLowerCase(); } catch { return null; }
};

/** Reject remote DB URLs without a CA cert, non-PEM CA certs, or query strings when TLS/CA applies. */
export const isUsableDbTarget = (url: string, ca: string | undefined): boolean => {
  if (!url || url.includes("?")) return false;
  const host = pgHostOf(url);
  if (host === null) return false;
  if (ca !== undefined && !ca.includes("BEGIN CERTIFICATE")) return false;
  return LOOPBACK.has(host) || ca !== undefined;
};
