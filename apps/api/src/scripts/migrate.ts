// Entry point: apply supabase/migrations to a local database (loopback only).
import { migrate } from "@zs/db";
import { localPool } from "./cli-kit.js";

const { target, pool } = localPool(1);
try { await migrate(pool); console.log(`Migrations applied to ${target.database}`); }
finally { await pool.end(); }
