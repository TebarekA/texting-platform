import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { migrate as migratePg } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import * as schema from "./schema";
import { APP_ROOT, config } from "../config";

export type Db = PgliteDatabase<typeof schema>;
export { schema };

const migrationsFolder = path.join(APP_ROOT, "drizzle");

export interface OpenedDb {
  db: Db;
  kind: "pglite" | "pglite-memory" | "postgres";
  close: () => Promise<void>;
}

// DATABASE_URL set → Postgres (Supabase later). Otherwise PGlite in app/data. `memory` is for tests.
export async function openDb(opts: { memory?: boolean } = {}): Promise<OpenedDb> {
  if (!opts.memory && config.databaseUrl) {
    const supabase = /supabase\.(co|com)/.test(config.databaseUrl);
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 12, ssl: supabase ? { rejectUnauthorized: false } : undefined });
    pool.on("error", (e) => console.error("[db] idle connection error:", e.message));
    const db = drizzlePg(pool, { schema });
    await migratePg(db, { migrationsFolder });
    await lockDown(pool);
    return { db: db as unknown as Db, kind: "postgres", close: () => pool.end() };
  }
  let client: PGlite;
  if (opts.memory) {
    client = new PGlite();
  } else {
    fs.mkdirSync(config.dataDir, { recursive: true });
    client = new PGlite(path.join(config.dataDir, "pglite"));
  }
  const db = drizzlePglite(client, { schema });
  await migratePglite(db, { migrationsFolder });
  return { db, kind: opts.memory ? "pglite-memory" : "pglite", close: () => client.close() };
}

// Supabase publishes the public schema through its own REST API. The browser never talks to the database here,
// so every table gets row-level security with no policies, and the API roles get no privileges at all.
// The app connects as the tables' owner, which row-level security does not restrict.
async function lockDown(pool: pg.Pool): Promise<void> {
  try {
    await pool.query(`
      do $$
      declare r record; has_api_roles boolean;
      begin
        select count(*) = 2 into has_api_roles from pg_roles where rolname in ('anon', 'authenticated');
        for r in select tablename from pg_tables where schemaname = 'public' and tableowner = current_user loop
          execute format('alter table public.%I enable row level security', r.tablename);
          if has_api_roles then
            execute format('revoke all on public.%I from anon, authenticated', r.tablename);
          end if;
        end loop;
      end $$;`);
  } catch (e) {
    console.error("[db] could not lock down tables:", e instanceof Error ? e.message : e);
  }
}
