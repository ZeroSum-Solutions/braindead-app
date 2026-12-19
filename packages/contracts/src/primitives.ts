import { z } from "zod";

export const I32_MAX = 2_147_483_647;
export const uuidSchema = z.uuid().toLowerCase();
export const idSchema = uuidSchema;
export const instantSchema = z.iso.datetime({ precision: 3 });
/** Stored/replayed instants accept any UTC ISO string with ms (legacy rows may predate year 0001). */
export const storedInstantSchema = instantSchema;
/** Client instants: UTC years 0001..9999 (Postgres has no year 0). Bind as string, never Date. */
export const supportedInstantSchema = instantSchema.refine(
  (instant) => !instant.startsWith("0000-"), "Instant is outside the supported years 0001 through 9999",
);

export const isPostgresText = (value: string): boolean => !/[\u0000\uD800-\uDFFF]/u.test(value);
export const postgresText = (min: number, max: number, m = PG_TEXT_ERR) => z.string().min(min).max(max).refine(isPostgresText, m);
export const trimmedPgText = (min: number, max: number, m = PG_TEXT_ERR) => z.string().trim().min(min).max(max).refine(isPostgresText, m);
/** Postgres char_length counts code points (emoji = 1); optional oneLine forbids Unicode controls. */
export const PG_TEXT_ERR = "Text is not valid in Postgres";
export const cpText = (max: number, oneLine = false) => {
  const b = z.string().trim().min(1).refine((v) => [...v].length <= max, `Expected at most ${max} characters`);
  return (oneLine ? b.refine((v) => !/\p{Cc}/u.test(v), "Expected one line of text") : b).refine(isPostgresText, PG_TEXT_ERR);
};
export const oneLinePgText = (min: number, max: number, msg = "Must be one line") =>
  postgresText(min, max).refine((v) => !/[\r\n]/.test(v), msg);
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "Lowercase hex SHA-256");
export const b64url43Schema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const httpsUrl = (max?: number) => (max ? z.url({ protocol: /^https$/ }).max(max) : z.url({ protocol: /^https$/ }));
export const intRange = (min: number, max: number) => z.number().int().min(min).max(max);
export const nonnegInt = z.number().int().min(0);
export const posInt = z.number().int().min(1);
export const revInt = (min = 1) => intRange(min, I32_MAX);
export const safeRevInt = (max = Number.MAX_SAFE_INTEGER) => intRange(1, max);
export const unique = <T>(values: readonly T[]) => new Set(values).size === values.length;
export const uniqueLower = (values: readonly string[]) => unique(values.map((v) => v.toLowerCase()));
export const obj = z.strictObject;
export const int = z.number().int();
export const str = (min: number, max: number) => z.string().min(min).max(max);
export const emptyObjectSchema = obj({});
export const listResponseSchema = <Item extends z.ZodType>(item: Item) => obj({ items: z.array(item) });

// Bound work before recursive zod parsing or JSON canonicalization.
function safeJson(value: unknown): boolean {
  const stack = [{ value, depth: 0 }];
  const seen = new WeakSet<object>();
  let nodes = 0;
  let textBudget = 262144;
  while (stack.length) {
    const { value: cur, depth } = stack.pop()!;
    if (++nodes > 10000 || depth > 32) return false;
    if (typeof cur === "string") { if (!isPostgresText(cur)) return false; textBudget -= cur.length; }
    else if (typeof cur === "number") { if (!Number.isFinite(cur)) return false; }
    else if (cur !== null && typeof cur === "object") {
      if (seen.has(cur)) return false;
      seen.add(cur);
      if (!Array.isArray(cur) && ![Object.prototype, null].includes(Object.getPrototypeOf(cur))) return false;
      if (Array.isArray(cur) && cur.length + nodes + stack.length > 10000) return false;
      const entries = Object.entries(cur);
      if (entries.length + nodes + stack.length > 10000) return false;
      for (const [k, v] of entries) {
        if (!isPostgresText(k)) return false;
        textBudget -= k.length;
        stack.push({ value: v, depth: depth + 1 });
      }
    } else if (cur !== null && typeof cur !== "boolean") return false;
    if (textBudget < 0) return false;
  }
  return true;
}

export const jsonValueSchema = z.unknown().superRefine((value, ctx) => {
  if (!safeJson(value)) ctx.addIssue({
    code: "custom", message: "JSON must use valid Postgres text, at most 32 levels, 10000 nodes and 262144 text units; "
      + "cycles and shared object references are rejected",
  });
}).pipe(z.json());
export type JsonValue = z.infer<typeof jsonValueSchema>;

export const pageCursorSchema = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/, "Not a page cursor");
export const pageQuery = (maxLimit = 100) => obj({
  limit: z.coerce.number().int().min(1).max(maxLimit).default(50),
  offset: z.coerce.number().int().min(0).max(100000).default(0), cursor: pageCursorSchema.optional(),
});
export const pageQuerySchema = pageQuery();
export type PageQuery = z.infer<typeof pageQuerySchema>;
export const pageSchema = <Item extends z.ZodType>(item: Item) => obj({
  items: z.array(item), limit: int, offset: int, nextOffset: int.nullable(), nextCursor: z.string().nullable(),
});

export const targetSchema = obj({ tenantId: uuidSchema, type: postgresText(1, 100), id: uuidSchema });
export const approvalReferenceSchema = obj({ tenantId: uuidSchema, id: uuidSchema });
export const actionBindingSchema = obj({
  tenantId: uuidSchema, actorId: uuidSchema, actionType: postgresText(1, 100),
  target: targetSchema, payload: jsonValueSchema, approvalReference: approvalReferenceSchema,
});
export const actionCommandSchema = actionBindingSchema.omit({ tenantId: true, actorId: true })
  .extend({ idempotencyKey: postgresText(1, 200) });
export const actionResultSchema = obj({ actionId: uuidSchema, result: jsonValueSchema });
export type Target = z.infer<typeof targetSchema>; export type ApprovalReference = z.infer<typeof approvalReferenceSchema>;
export type ActionBinding = z.infer<typeof actionBindingSchema>; export type ActionCommand = z.infer<typeof actionCommandSchema>;
export type ActionResult = z.infer<typeof actionResultSchema>;

export const cmdSchema = <A extends string, T extends string, P extends z.ZodType>(
  actionType: A, targetType: T, payload: P,
) => actionCommandSchema.extend({
  actionType: z.literal(actionType),
  target: targetSchema.extend({ type: z.literal(targetType) }),
  payload,
});
const eqIdCmd = <A extends string, T extends string, P extends z.ZodType>(a: A, t: T, p: P, k: string, msg?: string) =>
  cmdSchema(a, t, p).refine(
    (c) => (c as { target: { id: string } }).target.id === (c as { payload: Record<string, unknown> }).payload[k],
    msg ?? `Target must equal ${k}`);
export const idCmdSchema = <A extends string, T extends string, P extends z.ZodType>(
  actionType: A, targetType: T, payload: P, idKey: keyof z.output<P> & string, msg?: string,
) => eqIdCmd(actionType, targetType, payload, idKey, msg);
export const tenantCmdSchema = <A extends string, T extends string, P extends z.ZodType>(
  actionType: A, targetType: T, payload: P, msg?: string,
) => cmdSchema(actionType, targetType, payload).refine(
  (c) => (c as { target: { id: string; tenantId: string } }).target.id === (c as { target: { tenantId: string } }).target.tenantId,
  msg ?? `Target must be the tenant's ${targetType}`);
export const tenantCmd = <T extends string>(targetType: T) =>
  <A extends string, P extends z.ZodType>(a: A, p: P, msg?: string) => tenantCmdSchema(a, targetType, p, msg);
export const targetCmd = <T extends string, K extends string>(targetType: T, idKey: K) =>
  <A extends string, P extends z.ZodType<Record<K, unknown>>>(a: A, p: P, msg?: string) => eqIdCmd(a, targetType, p, idKey, msg);
export const actionOutSchema = <R extends z.ZodType>(result: R) => actionResultSchema.extend({ result });

export type ActionErrorCode =
  | "NotImplemented" | "IdempotencyConflict" | "BindingMismatch" | "TenantDenied"
  | "Conflict" | "ValidationFailed" | "NotFound";
export class ActionError<Code extends ActionErrorCode = ActionErrorCode> extends Error {
  constructor(readonly code: Code, message: string, readonly details: Readonly<Record<string, JsonValue>> = {}) {
    super(message);
    this.name = code;
  }
}
export class NotImplemented extends ActionError<"NotImplemented"> {
  constructor(message = "Action type is not registered") { super("NotImplemented", message); }
}
export class IdempotencyConflict extends ActionError<"IdempotencyConflict"> {
  constructor(message = "Idempotency key was used with another payload") { super("IdempotencyConflict", message); }
}
export class BindingMismatch extends ActionError<"BindingMismatch"> {
  constructor(message = "Action binding does not match") { super("BindingMismatch", message); }
}
export class TenantDenied extends ActionError<"TenantDenied"> {
  constructor(message = "Tenant access denied") { super("TenantDenied", message); }
}
export class Conflict extends ActionError<"Conflict"> {
  constructor(m = "State conflict", d: Readonly<Record<string, JsonValue>> = {}) { super("Conflict", m, d); }
}
export class ValidationFailed extends ActionError<"ValidationFailed"> {
  constructor(message = "Invalid action command") { super("ValidationFailed", message); }
}
export class NotFound extends ActionError<"NotFound"> {
  constructor(message = "Not found") { super("NotFound", message); }
}
