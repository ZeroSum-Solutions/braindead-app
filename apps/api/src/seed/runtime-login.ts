// Local dev only: ensures an unprivileged runtime LOGIN role (member of authenticated only, no role settings).
import type { Pool } from "pg";

export async function ensureRuntimeLogin(admin: Pool, login: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(login)) throw new Error("Runtime login must be a plain lowercase role name");
  const client = await admin.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('zs-business:test-logins',0))");
    await client.query(`DO $$ DECLARE db name; BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${login}') THEN
        CREATE ROLE ${login} LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${login}' AND
        (NOT rolcanlogin OR NOT rolinherit OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication))
        OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member='${login}'::regrole AND roleid <> 'authenticated'::regrole) THEN
        RAISE EXCEPTION 'Unsafe runtime login role ${login}';
      END IF;
      FOR db IN SELECT d.datname FROM pg_db_role_setting s JOIN pg_database d ON d.oid=s.setdatabase
        WHERE s.setrole='${login}'::regrole LOOP
        EXECUTE format('ALTER ROLE %I IN DATABASE %I RESET ALL', '${login}', db);
      END LOOP;
      ALTER ROLE ${login} RESET ALL;
      IF EXISTS (SELECT 1 FROM pg_db_role_setting WHERE setrole='${login}'::regrole) THEN
        RAISE EXCEPTION 'Runtime login role ${login} still has role settings';
      END IF;
    END $$; GRANT authenticated TO ${login};`);
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; }
  finally { client.release(); }
}
