// Local-only stand-in for Supabase Auth (loopback pools only; refuses real Supabase auth schemas).
import { randomUUID } from "node:crypto";
import type { Pool, QueryResultRow } from "pg";
import { assertLocalPool } from "./local-target.js";

function localQuery<T extends QueryResultRow = QueryResultRow>(pool: Pool, text: string, values?: unknown[]) {
  try { assertLocalPool(pool); }
  catch { throw new Error("The local auth stub only runs against a loopback database built from a plain connection string"); }
  return pool.query<T>(text, values);
}
const AUTH_STUB_SQL = `CREATE SCHEMA IF NOT EXISTS auth; REVOKE ALL ON SCHEMA auth FROM PUBLIC;
  CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text UNIQUE,
    raw_app_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb, banned_until timestamptz, deleted_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), not_after timestamptz);
  REVOKE ALL ON auth.users, auth.sessions FROM PUBLIC;
  ALTER TABLE auth.users ENABLE ROW LEVEL SECURITY; ALTER TABLE auth.sessions ENABLE ROW LEVEL SECURITY;
  CREATE SCHEMA IF NOT EXISTS zs_local_auth; REVOKE ALL ON SCHEMA zs_local_auth FROM PUBLIC;
  CREATE OR REPLACE FUNCTION zs_local_auth.session_is_live(p_session uuid, p_user uuid, p_now timestamptz)
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT p_session IS NOT NULL AND p_user IS NOT NULL AND p_now IS NOT NULL AND EXISTS (
      SELECT 1 FROM auth.sessions s JOIN auth.users u ON u.id = s.user_id WHERE s.id = p_session AND s.user_id = p_user
        AND (s.not_after IS NULL OR s.not_after > p_now) AND (u.banned_until IS NULL OR u.banned_until <= p_now) AND u.deleted_at IS NULL) $fn$;
  REVOKE ALL ON FUNCTION zs_local_auth.session_is_live(uuid, uuid, timestamptz) FROM PUBLIC;
  DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
    GRANT USAGE ON SCHEMA zs_local_auth TO authenticated; GRANT EXECUTE ON FUNCTION zs_local_auth.session_is_live(uuid, uuid, timestamptz) TO authenticated; END IF; END $$;`;

export async function installAuthStub(pool: Pool): Promise<void> {
  const { rows } = await localQuery<{ real: boolean }>(pool, `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='supabase_auth_admin')
    OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('auth.users') AND attname='encrypted_password') AS real`);
  if (rows[0]?.real) throw new Error("Refusing to stub auth: this database has a real Supabase auth schema");
  await localQuery(pool, AUTH_STUB_SQL);
}
export interface LocalAuthUser { readonly id?: string; readonly email: string; readonly appMetadata?: Record<string, unknown> }
export interface LocalAuthUserRecord { readonly id: string; readonly tenantId: string | null }
export const upsertAuthUser = async (pool: Pool, u: LocalAuthUser) => (await localQuery<{ id: string }>(pool,
  "INSERT INTO auth.users (id,email,raw_app_meta_data) VALUES ($1,lower($2),$3::jsonb) "
  + "ON CONFLICT (id) DO UPDATE SET email=EXCLUDED.email, raw_app_meta_data=EXCLUDED.raw_app_meta_data RETURNING id",
  [u.id ?? randomUUID(), u.email, JSON.stringify(u.appMetadata ?? {})])).rows[0]!.id;
export const startAuthSession = async (pool: Pool, userId: string, opts: { id?: string; notAfter?: Date } = {}) =>
  (await localQuery<{ id: string }>(pool, "INSERT INTO auth.sessions (id,user_id,not_after) VALUES ($1,$2,$3) RETURNING id",
    [opts.id ?? randomUUID(), userId, opts.notAfter ?? null])).rows[0]!.id;
export const endAuthSession = async (pool: Pool, sessionId: string) => { await localQuery(pool, "DELETE FROM auth.sessions WHERE id=$1", [sessionId]); };
export async function findAuthUserByEmail(pool: Pool, email: string): Promise<LocalAuthUserRecord | null> {
  if (!(await localQuery<{ present: boolean }>(pool, "SELECT to_regclass('auth.users') IS NOT NULL AS present")).rows[0]?.present)
    throw new Error("This database has no auth.users; run seed:demo or install the local auth stub first");
  const r = (await localQuery<{ id: string; tenant_id: string | null }>(pool,
    "SELECT id, raw_app_meta_data->>'tenant_id' AS tenant_id FROM auth.users WHERE lower(email)=lower($1) AND deleted_at IS NULL", [email])).rows[0];
  return r ? { id: r.id, tenantId: r.tenant_id } : null;
}
export async function setAuthUserTenant(pool: Pool, userId: string, tenantId: string): Promise<void> {
  const { rowCount } = await localQuery(pool,
    "UPDATE auth.users SET raw_app_meta_data=raw_app_meta_data || jsonb_build_object('tenant_id',$2::text) WHERE id=$1 AND deleted_at IS NULL", [userId, tenantId]);
  if (rowCount !== 1) throw new Error(`No live auth user ${userId} to set the tenant claim on`);
}
export const readAuthUserTenant = async (pool: Pool, userId: string) => (await localQuery<{ tenant_id: string | null }>(pool,
  "SELECT raw_app_meta_data->>'tenant_id' AS tenant_id FROM auth.users WHERE id=$1 AND deleted_at IS NULL", [userId])).rows[0]?.tenant_id ?? null;
