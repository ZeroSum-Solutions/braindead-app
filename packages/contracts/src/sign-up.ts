// Public sign-up (sign-up.md): the API's two public routes and the two signed operations of the sign-up worker.
import { z } from "zod";
import { memberEmailSchema } from "./members.js";
import { idSchema, obj } from "./primitives.js";

export const SIGN_UP_OPERATIONS = Object.freeze(["start", "complete"] as const);
export type SignUpOperation = (typeof SIGN_UP_OPERATIONS)[number];
export const SIGN_UP_PATH_PREFIX = "/internal/sign-up/";
/** SU-6: the name of a signed-up tenant until setup names it. */
export const SIGN_UP_BUSINESS_NAME = "My business";

export const signUpStartRequestSchema = obj({ email: memberEmailSchema });
/** SU-4: says nothing about whether the address was known. */
export const signUpStartResponseSchema = obj({ accepted: z.literal(true) });
export const signUpCompleteRequestSchema = obj({ userId: idSchema, email: memberEmailSchema });
export const signUpOutcomeSchema = z.enum(["created", "exists", "email_in_use"]);
export const signUpCompleteResponseSchema = obj({ outcome: signUpOutcomeSchema });
export type SignUpOutcome = z.infer<typeof signUpOutcomeSchema>;

export const SIGN_UP_START_PATH = "/public/v1/sign-up/start", SIGN_UP_COMPLETE_PATH = "/public/v1/sign-up/complete";
/** SU-8: a client address that is not an IP counts in one shared bucket, as for sign-in. */
export const signUpStartBodySchema = obj({ address: z.string().max(512), email: memberEmailSchema });
