import { z } from "zod";
import { intRange, obj } from "./primitives.js";

export const SIGN_IN_ADMIT_PATH = "/public/v1/sign-in/admit";
export const SIGN_IN_WINDOW_MS = 15 * 60 * 1000;
export const SIGN_IN_DEFAULT_LIMITS = { perAddress: 5, global: 30 } as const;
export const SIGN_IN_DIRECT_ADDRESS = "direct";
const count = intRange(1, 10_000);
/** Both buckets charge atomically; non-address values fall into "direct". */
export const signInAdmitBodySchema = obj({ address: z.string().max(512), perAddress: count, global: count });
export type SignInAdmitBody = z.infer<typeof signInAdmitBodySchema>;
export const signInLimiterSecretSchema = z.string().trim().min(32, "must be at least 32 characters")
  .regex(/^\S+$/, "must not contain whitespace");
