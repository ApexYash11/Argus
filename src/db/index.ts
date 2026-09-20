import { Database } from "bun:sqlite";
import { SCHEMA_SQL } from "./schema";
import path from "path";

let db: Database | null = null;

export function getDb(): Database {
  if (!db) {
    throw new Error("Database not initialized. Call initDb() first.");
  }
  return db;
}

/**
 * Open the database, retrying transient lock/checkpoint errors.
 *
 * Back-to-back argus processes on Windows (e.g. `audit` then `findings`) can
 * race the previous process's WAL checkpoint and fail with "database is
 * locked" or "disk I/O error" before busy_timeout helps. Retry the whole open
 * sequence a few times (same idiom as withTransaction below).
 */
function openWithRetry(dbPath: string, attempt = 0): Database {
  let d: Database | null = null;
  try {
    d = new Database(dbPath);
    d.exec("PRAGMA journal_mode = WAL");
    d.exec("PRAGMA foreign_keys = ON");
    d.exec("PRAGMA busy_timeout = 5000");
    d.exec(SCHEMA_SQL);
    return d;
  } catch (err: any) {
    try { d?.close(); } catch { /* ignore */ }
    const transient = /locked|busy|busy_timeout|disk I\/O/i.test(err?.message ?? "");
    if (transient && attempt < 3) {
      const wait = 200 * 2 ** attempt;
      const start = Date.now();
      while (Date.now() - start < wait) { /* brief backoff */ }
      return openWithRetry(dbPath, attempt + 1);
    }
    throw err;
  }
}

export function initDb(workspaceDir: string): Database {
  if (db) closeDb();
  db = openWithRetry(path.join(workspaceDir, ".audit", "spend-auditor.db"));
  // Migrations
  try { db.exec("ALTER TABLE findings ADD COLUMN recommendation TEXT"); } catch {}
  try { db.exec("ALTER TABLE calibration ADD COLUMN resolve_count INTEGER DEFAULT 0"); } catch {}
  return db;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/** Run fn inside a single SQLite transaction (bulk inserts go from ~30 rows/s to thousands). */
export function withTransaction<T>(fn: () => T, retries = 3): T {
  const d = getDb();
  let attempt = 0;
  for (;;) {
    try {
      d.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        d.exec("COMMIT");
        return result;
      } catch (err) {
        try { d.exec("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      }
    } catch (err: any) {
      const busy = /locked|busy|busy_timeout/i.test(err?.message ?? "");
      if (busy && attempt < retries) {
        attempt++;
        const wait = 100 * 4 ** (attempt - 1);
        const start = Date.now();
        while (Date.now() - start < wait) { /* brief backoff */ }
        continue;
      }
      if (busy) {
        throw new Error(
          "database is locked — another argus process (audit, web, or chat) is likely still running. Close it and retry."
        );
      }
      throw err;
    }
  }
}

/**
 * Run a statement with named ($param) bindings.
 *
 * Bun's SQLite runtime supports named-parameter objects on `Database.run`
 * (documented in bun-types sqlite.d.ts), but the type signature only accepts
 * positional bindings — so callers were forced into `as any` casts. This
 * wrapper carries the single necessary cast in one audited place.
 */
export function runNamed(sql: string, params: Record<string, string | number | bigint | Uint8Array | null>): void {
  (getDb().run as (sql: string, params: Record<string, string | number | bigint | Uint8Array | null>) => void)(sql, params);
}
