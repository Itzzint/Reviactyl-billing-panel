import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { attachSecretKey, encryptLegacySecrets } from './secrets.js';

// Columns of the subscriptions table, in order. Used when a table is rebuilt by a migration.
const SUBSCRIPTION_COLUMNS =
  'id, user_id, plan_id, cycle, status, period_start, period_end, cancel_at_period_end, pending_plan_id, ' +
  'pending_cycle, pending_kind, pending_invoice_id, ptero_server_id, ptero_identifier, node_id, suspended, ' +
  'provision_error, coupon_id, coupon_periods_left, created_at';

// One subscription per customer. 'pending_payment' until the first invoice is paid.
// coupon_periods_left: how many more period invoices get the coupon's discount; NULL means no limit.
const subscriptionsTable = (name) => `
CREATE TABLE IF NOT EXISTS ${name} (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id              INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  plan_id              TEXT NOT NULL REFERENCES plans(id),
  cycle                TEXT NOT NULL CHECK (cycle IN ('weekly','monthly','yearly')),
  status               TEXT NOT NULL CHECK (status IN ('pending_payment','active','past_due','cancelled')),
  period_start         INTEGER,
  period_end           INTEGER,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0 CHECK (cancel_at_period_end IN (0,1)),
  pending_plan_id      TEXT REFERENCES plans(id),
  pending_cycle        TEXT CHECK (pending_cycle IN ('weekly','monthly','yearly') OR pending_cycle IS NULL),
  pending_kind         TEXT CHECK (pending_kind IN ('scheduled','upgrade') OR pending_kind IS NULL),
  pending_invoice_id   INTEGER,
  ptero_server_id      INTEGER,
  ptero_identifier     TEXT,
  node_id              INTEGER,
  suspended            INTEGER NOT NULL DEFAULT 0 CHECK (suspended IN (0,1)),
  provision_error      TEXT,
  coupon_id            INTEGER REFERENCES coupons(id),
  coupon_periods_left  INTEGER CHECK (coupon_periods_left IS NULL OR coupon_periods_left >= 0),
  created_at           INTEGER NOT NULL
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  email                TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name                 TEXT NOT NULL,
  password_hash        TEXT NOT NULL,
  is_admin             INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0,1)),
  pterodactyl_user_id  INTEGER,
  -- Credit in cents, applied automatically to new invoices.
  balance_cents        INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  created_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- A password was right and a second factor is still owed. Only a hash of the token is stored.
CREATE TABLE IF NOT EXISTS login_challenges (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0
);

-- One-time recovery codes for two-factor sign-in. Only hashes are stored.
CREATE TABLE IF NOT EXISTS totp_recovery (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_recovery_user ON totp_recovery(user_id);

-- A plan is what customers buy. Each subscription provisions one Pterodactyl server
-- built from the plan's limits, egg and docker image.
CREATE TABLE IF NOT EXISTS plans (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active','frozen','sold_out','unavailable')),
  -- NULL means the plan is not offered on a weekly cycle.
  weekly_cents        INTEGER CHECK (weekly_cents IS NULL OR weekly_cents >= 0),
  monthly_cents       INTEGER NOT NULL CHECK (monthly_cents >= 0),
  yearly_cents        INTEGER NOT NULL CHECK (yearly_cents >= 0),
  memory_mb           INTEGER NOT NULL CHECK (memory_mb > 0),
  disk_mb             INTEGER NOT NULL CHECK (disk_mb > 0),
  cpu_pct             INTEGER NOT NULL CHECK (cpu_pct > 0),
  ptero_egg_id        INTEGER NOT NULL,
  ptero_docker_image  TEXT NOT NULL,
  ptero_startup       TEXT NOT NULL,
  -- How a purchase picks its node: 'customer' (customer chooses, or Random), 'random' (system picks),
  -- or 'fixed' (always node_id).
  placement           TEXT NOT NULL DEFAULT 'customer'
                      CHECK (placement IN ('customer','random','fixed')),
  node_id             INTEGER,
  features            TEXT NOT NULL DEFAULT '[]',
  sort_order          INTEGER NOT NULL DEFAULT 0
);

-- Discount codes. 'product' coupons reduce a plan purchase; 'balance' coupons add credit to the account.
CREATE TABLE IF NOT EXISTS coupons (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  code              TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name              TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('percent','fixed')),
  amount            INTEGER NOT NULL CHECK (amount > 0),
  target            TEXT NOT NULL CHECK (target IN ('product','balance')),
  plan_ids          TEXT,                    -- JSON array of plan IDs; NULL means every plan
  duration          TEXT NOT NULL CHECK (duration IN ('once','temporary','permanent')),
  duration_periods  INTEGER CHECK (duration_periods IS NULL OR duration_periods > 0),
  max_uses_total    INTEGER CHECK (max_uses_total IS NULL OR max_uses_total > 0),
  max_uses_per_user INTEGER CHECK (max_uses_per_user IS NULL OR max_uses_per_user > 0),
  starts_at         INTEGER,
  expires_at        INTEGER,
  active            INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at        INTEGER NOT NULL
);

${subscriptionsTable('subscriptions')}

CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  coupon_id       INTEGER NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id INTEGER REFERENCES subscriptions(id) ON DELETE SET NULL,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_redemptions_coupon ON coupon_redemptions(coupon_id, user_id);

CREATE TABLE IF NOT EXISTS invoices (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  number          TEXT NOT NULL UNIQUE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id INTEGER REFERENCES subscriptions(id) ON DELETE SET NULL,
  description     TEXT NOT NULL,
  -- What is still due after the discount and the balance below.
  amount_cents    INTEGER NOT NULL CHECK (amount_cents >= 0),
  discount_cents  INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  balance_cents   INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  currency        TEXT NOT NULL DEFAULT 'USD',
  status          TEXT NOT NULL CHECK (status IN ('open','paid','void')),
  issued_at       INTEGER NOT NULL,
  due_at          INTEGER NOT NULL,
  paid_at         INTEGER
);
CREATE INDEX IF NOT EXISTS idx_invoices_user ON invoices(user_id, issued_at);

-- Records each payment, whether marked paid by an admin or reported by a payment provider later.
CREATE TABLE IF NOT EXISTS payments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id   INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  provider_ref TEXT,
  amount_cents INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
);

-- Record of administrator changes: who did what, and when. Never holds passwords.
CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    INTEGER,
  actor_email TEXT NOT NULL,
  action      TEXT NOT NULL,
  target      TEXT,
  detail      TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
-- Small key/value settings changed in the admin area.
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Attempts counted by the rate limiter, so limits survive a restart. Old rows are pruned.
CREATE TABLE IF NOT EXISTS rate_hits (
  key TEXT NOT NULL,
  at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_hits ON rate_hits(key, at);
`;

function columnNames(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function addColumnIfMissing(db, table, column, definition) {
  if (!columnNames(db, table).includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Brings databases created by earlier versions up to date. Each step is a no-op on a current database.
 * SQLite cannot change a CHECK constraint in place, so the subscriptions table is rebuilt when it
 * predates the weekly cycle.
 */
function migrate(db) {
  // Placement (node selection) for plans.
  addColumnIfMissing(db, 'plans', 'placement', "TEXT NOT NULL DEFAULT 'customer' CHECK (placement IN ('customer','random','fixed'))");
  if (columnNames(db, 'plans').includes('placement')) {
    db.exec("UPDATE plans SET placement = 'fixed' WHERE node_id IS NOT NULL AND placement = 'customer'");
  }
  addColumnIfMissing(db, 'plans', 'weekly_cents', 'INTEGER CHECK (weekly_cents IS NULL OR weekly_cents >= 0)');
  addColumnIfMissing(db, 'users', 'balance_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0)');
  addColumnIfMissing(db, 'invoices', 'discount_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0)');
  addColumnIfMissing(db, 'invoices', 'balance_cents', 'INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0)');
  addColumnIfMissing(db, 'subscriptions', 'coupon_id', 'INTEGER REFERENCES coupons(id)');
  addColumnIfMissing(db, 'subscriptions', 'coupon_periods_left', 'INTEGER CHECK (coupon_periods_left IS NULL OR coupon_periods_left >= 0)');

  // Eggs a customer can choose from: a JSON list. Plans from earlier versions get their one egg.
  addColumnIfMissing(db, 'plans', 'egg_options', "TEXT NOT NULL DEFAULT '[]'");
  const legacy = db.prepare("SELECT id, ptero_egg_id, ptero_docker_image, ptero_startup FROM plans WHERE egg_options = '[]'").all();
  for (const row of legacy) {
    const option = { eggId: row.ptero_egg_id, eggName: '', dockerImage: row.ptero_docker_image, startup: row.ptero_startup };
    db.prepare('UPDATE plans SET egg_options = ? WHERE id = ?').run(JSON.stringify([option]), row.id);
  }

  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'subscriptions'").get();
  if (!sql.includes("'weekly'")) rebuildSubscriptions(db);

  // Added after the rebuild, so they are not dropped by it. NULL means the plan's default egg.
  addColumnIfMissing(db, 'subscriptions', 'ptero_egg_id', 'INTEGER');
  addColumnIfMissing(db, 'subscriptions', 'ptero_docker_image', 'TEXT');
  addColumnIfMissing(db, 'subscriptions', 'ptero_startup', 'TEXT');

  // Support staff can read the admin area but change nothing. NULL for everyone else.
  // When the server was suspended. Its data is kept for SUSPENDED_DATA_DAYS, then the server is deleted.
  addColumnIfMissing(db, 'subscriptions', 'suspended_at', 'INTEGER');

  // Two-factor sign-in (optional per account). The secret is kept in the database, like the other
  // billing data; the database file itself must be protected (see Security in the README).
  addColumnIfMissing(db, 'users', 'totp_secret', 'TEXT');
  addColumnIfMissing(db, 'users', 'totp_enabled', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'users', 'totp_last_step', 'INTEGER NOT NULL DEFAULT -1');

  addColumnIfMissing(db, 'users', 'staff_role', "TEXT CHECK (staff_role IS NULL OR staff_role IN ('support'))");
  // When the reminder email for an unpaid invoice was sent. NULL means not yet.
  addColumnIfMissing(db, 'invoices', 'reminder_sent_at', 'INTEGER');
}

function rebuildSubscriptions(db) {
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN');
    db.exec(subscriptionsTable('subscriptions_new'));
    db.exec(`INSERT INTO subscriptions_new (${SUBSCRIPTION_COLUMNS}) SELECT ${SUBSCRIPTION_COLUMNS} FROM subscriptions`);
    db.exec('DROP TABLE subscriptions');
    db.exec('ALTER TABLE subscriptions_new RENAME TO subscriptions');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/**
 * Opens (and creates, if needed) the SQLite database and applies the schema.
 * Pass ':memory:' for an ephemeral database (used by the tests).
 */
export function openDb(file = process.env.DB_PATH || 'data/billing.db') {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);
  attachSecretKey(db, file);
  encryptLegacySecrets(db);
  return db;
}

/** Runs fn inside a transaction; rolls back if it throws. */
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
