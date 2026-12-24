// Public sign-up (sign-up.md): the two signed operations the API asks of the sign-up worker.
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
