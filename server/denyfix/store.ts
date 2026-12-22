// One database per practice (ADR 0130; requirements "A separate database for each practice").
// The control database (users, grants, audit chain) decides who may open a practice; only then is
// that practice's own database opened. Locally each practice is a SQLite file under
// AR_DENYFIX_DIR/<tenant>/<practice>.sqlite; on Google Cloud the same boundary maps to one Cloud SQL
// database per practice (docs/DENYFIX.md, status Planned).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from '../db/db.ts';
import type { Scope } from '../services/auth.ts';

const DIR = fileURLToPath(new URL('./db/', import.meta.url));
const MIGRATIONS = readdirSync(DIR).filter((f) => /^\d{3}_[\w-]+\.sql$/.test(f)).sort();
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export class PracticeStores {
  private open = new Map<string, Db>();
  /** ':memory:' keeps each practice in its own in-memory database (tests, demo). */
  readonly dir: string;
  private onOpen?: (db: Db) => void;
  /** onOpen runs once per practice database after migrations (e.g. re-evaluating after a rule version change). */
  constructor(dir: string, onOpen?: (db: Db) => void) { this.dir = dir; this.onOpen = onOpen; }

  /** The caller has already resolved the scope against its grants (server/services/auth.ts). */
  forScope(scope: Pick<Scope, 'tenantId' | 'clientId'>): Db {
    const { tenantId, clientId } = scope;
    if (!SAFE_ID.test(tenantId) || !SAFE_ID.test(clientId)) throw new Error('Unsafe practice id');
    const k = `${tenantId}/${clientId}`;
    let db = this.open.get(k);
    if (!db) {
      let path = ':memory:';
      if (this.dir !== ':memory:') { mkdirSync(join(this.dir, tenantId), { recursive: true }); path = join(this.dir, tenantId, `${clientId}.sqlite`); }
      db = new DatabaseSync(path);
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      migrate(db);
      this.onOpen?.(db);
      this.open.set(k, db);
    }
    return db;
  }

  /** Practices with an open database in this process (diagnostics only). */
  openCount(): number { return this.open.size; }

  closeAll(): void { for (const db of this.open.values()) db.close(); this.open.clear(); }
}

function migrate(db: Db): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const name of MIGRATIONS) {
    if (db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(name)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(readFileSync(join(DIR, name), 'utf8'));
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
}

/** Transaction on a practice database (the control-db tx() tracks only one nesting depth). */
export function ptx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
}
