'use strict';
/**
 * Database access.
 * - Production (Vercel): Postgres on Neon through `pg`, using DATABASE_URL (the pooled connection string).
 * - Local dev without DATABASE_URL: PGlite (real Postgres compiled to WASM) stored in ./data/pglite.
 *
 * SQL is written with `?` placeholders; they are turned into $1, $2, ... here.
 * Inside tx(), every q.* call automatically uses the transaction's connection.
 */
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS groups (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'INR',
  invite_code TEXT NOT NULL UNIQUE,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A member is a seat in a group. user_id is NULL for people added by name
-- who have not joined yet. They can claim the seat through the invite.
CREATE TABLE IF NOT EXISTS members (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id),
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  active SMALLINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (group_id, user_id)
);

CREATE TABLE IF NOT EXISTS pools (
  group_id INTEGER PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
  holder_member_id INTEGER NOT NULL REFERENCES members(id),
  low_threshold_pct INTEGER NOT NULL DEFAULT 20,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  low_notified SMALLINT NOT NULL DEFAULT 0,
  exhausted_notified SMALLINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pool_members (
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id),
  target INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, member_id)
);

CREATE TABLE IF NOT EXISTS pool_entries (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL CHECK (kind IN ('contribution','refund')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  note TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  amount INTEGER NOT NULL CHECK (amount > 0),
  pool_amount INTEGER NOT NULL DEFAULT 0 CHECK (pool_amount >= 0),
  split_method TEXT NOT NULL,
  date TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL REFERENCES users(id),
  updated_by INTEGER REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS expense_payers (
  expense_id INTEGER NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  PRIMARY KEY (expense_id, member_id)
);

CREATE TABLE IF NOT EXISTS expense_splits (
  expense_id INTEGER NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id),
  amount INTEGER NOT NULL CHECK (amount >= 0),
  input DOUBLE PRECISION,
  PRIMARY KEY (expense_id, member_id)
);

CREATE TABLE IF NOT EXISTS settlements (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  from_member INTEGER NOT NULL REFERENCES members(id),
  to_member INTEGER NOT NULL REFERENCES members(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  actor_user_id INTEGER REFERENCES users(id),
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id INTEGER REFERENCES groups(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  message TEXT NOT NULL,
  read SMALLINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Login / code-guessing limiter. Lives in the database because serverless instances share no memory.
CREATE TABLE IF NOT EXISTS rate_hits (
  key TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v2: password recovery
ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_hash TEXT;
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS schema_meta (version INTEGER NOT NULL);

CREATE INDEX IF NOT EXISTS idx_members_user ON members(user_id);
CREATE INDEX IF NOT EXISTS idx_members_group ON members(group_id);
CREATE INDEX IF NOT EXISTS idx_expenses_group ON expenses(group_id, date);
CREATE INDEX IF NOT EXISTS idx_entries_group ON pool_entries(group_id);
CREATE INDEX IF NOT EXISTS idx_settlements_group ON settlements(group_id);
CREATE INDEX IF NOT EXISTS idx_activity_group ON activity(group_id, id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read, id);
CREATE INDEX IF NOT EXISTS idx_rate_hits ON rate_hits(key, at);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
`;

const toDollar = (sql) => {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
};

/** Driver adapter: { query(text, params) -> rows, transaction(fn(queryFn)) , exec(sql) } */
let driverPromise;
function driver() {
  if (!driverPromise) driverPromise = makeDriver();
  return driverPromise;
}

async function makeDriver() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (url) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: url, max: Number(process.env.PG_POOL_MAX) || 5, idleTimeoutMillis: 10_000 });
    pool.on('error', (err) => console.error('Postgres pool error', err.message));
    return {
      query: async (text, params) => (await pool.query(text, params)).rows,
      exec: (sql) => pool.query(sql),
      async transaction(fn) {
        const client = await pool.connect();
        // One connection runs one query at a time; queue parallel calls (e.g. Promise.all in loadState).
        let chain = Promise.resolve();
        const query = (text, params) => {
          const next = chain.then(() => client.query(text, params));
          chain = next.catch(() => {});
          return next.then((r) => r.rows);
        };
        try {
          await client.query('BEGIN');
          const result = await fn(query);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
    };
  }
  if (process.env.VERCEL) {
    throw new Error('DATABASE_URL is not set. Connect a Neon database to this Vercel project.');
  }
  // Local development only. The module name is in a variable so Vercel's bundler does not ship PGlite.
  const mod = '@electric-sql/pglite';
  const { PGlite } = await import(mod);
  const dir = process.env.PGLITE_DIR || path.join(__dirname, '..', 'data', 'pglite');
  const db = dir === 'memory' ? new PGlite() : new PGlite(dir);
  await db.waitReady;
  // PGlite is a single connection: run everything through one queue so a plain query
  // can never land in the middle of someone else's transaction.
  let chain = Promise.resolve();
  const enqueue = (job) => {
    const next = chain.then(job, job);
    chain = next.catch(() => {});
    return next;
  };
  return {
    query: (text, params) => enqueue(async () => (await db.query(text, params)).rows),
    exec: (sql) => enqueue(() => db.exec(sql)),
    transaction: (fn) => enqueue(() => db.transaction((t) => fn(async (text, params) => (await t.query(text, params)).rows))),
  };
}

// Bump when SCHEMA changes. A cold start does one quick version check instead of ~30 DDL round trips.
const SCHEMA_VERSION = 2;

async function schemaIsCurrent(d) {
  try {
    const rows = await d.query('SELECT max(version) AS v FROM schema_meta');
    return Number(rows[0]?.v) >= SCHEMA_VERSION;
  } catch {
    return false; // table does not exist yet
  }
}

let schemaPromise;
async function ready() {
  const d = await driver();
  if (!schemaPromise) {
    schemaPromise = (async () => {
      if (await schemaIsCurrent(d)) return;
      await d.transaction(async (query) => {
        // Serialise schema setup if several cold starts happen at once.
        await query('SELECT pg_advisory_xact_lock(724301)');
        for (const stmt of SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) await query(stmt);
        await query('DELETE FROM schema_meta');
        await query('INSERT INTO schema_meta (version) VALUES ($1)', [SCHEMA_VERSION]);
      });
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  await schemaPromise;
  return d;
}

const txStore = new AsyncLocalStorage();

async function run(text, params) {
  const sql = toDollar(text);
  const inTx = txStore.getStore();
  if (inTx) return inTx(sql, params);
  const d = await ready();
  return d.query(sql, params);
}

const q = {
  all: (sql, ...args) => run(sql, args),
  get: async (sql, ...args) => (await run(sql, args))[0],
  run: (sql, ...args) => run(sql, args),
};

/** Run fn inside a transaction. Nested calls reuse the outer transaction. */
async function tx(fn) {
  if (txStore.getStore()) return fn();
  const d = await ready();
  return d.transaction((query) => txStore.run(query, fn));
}

/** Serialise all writes to one group (pool balance checks depend on it). Call inside tx(). */
async function lockGroup(groupId) {
  await q.get('SELECT id FROM groups WHERE id = ? FOR UPDATE', groupId);
}

module.exports = { q, tx, lockGroup, ready };
