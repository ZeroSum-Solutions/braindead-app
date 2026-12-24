import pg from "pg";
import type { AuthStore, FakeUser } from "./fake-gotrue";

interface UserRow { id: string; email: string; raw_app_meta_data: Record<string, unknown> }
const toUser = (r: UserRow | undefined): FakeUser | null => (r ? { id: r.id, email: r.email, appMetadata: r.raw_app_meta_data } : null);

export function pgAuthStore(pool: pg.Pool): AuthStore {
  const user = async (col: string, val: string) => toUser((await pool.query<UserRow>(
    `SELECT id, email, raw_app_meta_data FROM auth.users
     WHERE ${col} = $1 AND deleted_at IS NULL AND (banned_until IS NULL OR banned_until <= now())`, [val],
  )).rows[0]);
  return {
    userByEmail: (email) => user("email", email.toLowerCase()),
    userById: (id) => user("id::text", id),
    async startSession(userId) {
      const { rows } = await pool.query<{ id: string }>(
        "INSERT INTO auth.sessions (id, user_id) VALUES (gen_random_uuid(), $1) RETURNING id", [userId],
      );
      return rows[0]!.id;
    },
    async sessionIsLive(id) {
      const { rows } = await pool.query(
        "SELECT 1 FROM auth.sessions WHERE id::text = $1 AND (not_after IS NULL OR not_after > now())", [id],
      );
      return rows.length > 0;
    },
    async createUser(email, appMetadata) {
      const { rows } = await pool.query<UserRow>(
        `INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES (gen_random_uuid(), $1, $2::jsonb)
         RETURNING id, email, raw_app_meta_data`, [email.toLowerCase(), JSON.stringify(appMetadata)],
      );
      return toUser(rows[0])!;
    },
    async setAppMetadata(id, changes) {
      return toUser((await pool.query<UserRow>(
        `UPDATE auth.users SET raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || $2::jsonb WHERE id::text = $1
         RETURNING id, email, raw_app_meta_data`, [id, JSON.stringify(changes)],
      )).rows[0]);
    },
    async endSession(id) { await pool.query("DELETE FROM auth.sessions WHERE id::text = $1", [id]); },
    async endUserSessions(userId, keep) {
      await pool.query("DELETE FROM auth.sessions WHERE user_id::text = $1 AND id::text IS DISTINCT FROM $2", [userId, keep ?? null]);
    },
  };
}
