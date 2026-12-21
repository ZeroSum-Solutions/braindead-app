import { z } from "zod";
import { cmdSchema, httpsUrl, idSchema, intRange, nonnegInt, obj, posInt } from "./primitives.js";

export const WALLET_TOPUP_CREATE_ACTION = "wallet.topup.create";
const amountSchema = intRange(1, 100_000_000);
export const createTopUpRequestSchema = obj({ amount: amountSchema });
export const createTopUpInputSchema = obj({ topupId: idSchema, amount: amountSchema });
export const createTopUpCommandSchema = cmdSchema(WALLET_TOPUP_CREATE_ACTION, "wallet_topup", createTopUpInputSchema);
export const topUpStatusSchema = z.enum(["pending", "paid", "failed", "expired", "mismatch"]);
export const topUpSchema = obj({
  id: idSchema, amount: posInt, currency: z.string().regex(/^[a-z]{3}$/), status: topUpStatusSchema,
  refunded: nonnegInt, createdAt: z.iso.datetime(), paidAt: z.iso.datetime().nullable(),
});
export type TopUp = z.infer<typeof topUpSchema>;
export const createTopUpResponseSchema = obj({ topup: topUpSchema, checkoutUrl: httpsUrl() });
