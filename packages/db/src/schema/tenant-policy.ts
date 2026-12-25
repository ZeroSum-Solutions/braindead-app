import { sql } from "drizzle-orm";
import { foreignKey, pgPolicy, pgRole, timestamp, type AnyPgColumn } from "drizzle-orm/pg-core";

const authenticated = pgRole("authenticated").existing();
const dispatcher = pgRole("zs_dispatcher").existing();
export const ts = (name: string) => timestamp(name, { withTimezone: true });
export const fk = (name: string, columns: [AnyPgColumn, ...AnyPgColumn[]], foreignColumns: [AnyPgColumn, ...AnyPgColumn[]]) =>
  foreignKey({ name, columns, foreignColumns });
// Scalar subselect evaluates current_setting once per statement (auth_rls_initplan).
export const tenantPolicy = (tenantId: AnyPgColumn, dispatcherToo = false) => {
  const scope = sql`${tenantId} = nullif((select current_setting('app.tenant_id', true)), '')::uuid`;
  return pgPolicy("tenant_scope", { for: "all", to: dispatcherToo ? [authenticated, dispatcher] : authenticated, using: scope, withCheck: scope });
};
