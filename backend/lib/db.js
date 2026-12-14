// SQLite database wrapper for MSTBL purchase service.
// Uses better-sqlite3 (sync API, single-file DB, zero-ops).
//
// Tables:
//   orders        - one row per purchase intent (quote)
//   admin_users   - admin accounts (bcrypt + TOTP)
//   admin_sessions- active admin sessions (cookie-based)
//   audit_log     - immutable log of every admin action

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.MSTBL_DATA_DIR || path.join(__dirname, '..', 'data');
const DB_PATH  = process.env.MSTBL_DB_PATH  || path.join(DATA_DIR, 'mstbl.db');

fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS orders (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id            TEXT UNIQUE NOT NULL,           -- our internal id (uuid-ish)
  np_payment_id       TEXT,                            -- NOWPayments numeric id
  np_invoice_id       TEXT,                            -- NOWPayments invoice id (if used)
  user_wasm_address   TEXT NOT NULL,                   -- buyer's destination on millioncoins
  user_ip             TEXT,
  usd_amount          REAL NOT NULL,                   -- price in USD that user pays
  mstbl_micro         TEXT NOT NULL,                   -- MSTBL to deliver, in umstbl (string for big ints)
  price_per_mstbl     REAL NOT NULL,                   -- locked at quote time
  pay_currency        TEXT,                            -- e.g. usdcerc20, usdctrc20
  pay_amount          TEXT,                            -- amount in pay_currency
  pay_address         TEXT,                            -- deposit address from NOWPayments
  np_status           TEXT DEFAULT 'quoted',           -- waiting|confirming|confirmed|sending|partially_paid|finished|failed|refunded|expired|quoted
  delivery_status     TEXT DEFAULT 'pending',          -- pending|auto_approved|manual_pending|sending|sent|failed|rejected
  delivery_tx_hash    TEXT,
  delivery_attempts   INTEGER DEFAULT 0,
  delivery_error      TEXT,
  admin_actor         TEXT,                            -- username of admin who approved/rejected
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  quote_valid_until   TEXT NOT NULL,                   -- ISO ts; reject /claim after this
  paid_at             TEXT,                            -- when IPN says finished
  delivered_at        TEXT,                            -- when MsgSend confirmed
  notes               TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_np_payment ON orders(np_payment_id);
CREATE INDEX IF NOT EXISTS idx_orders_status      ON orders(np_status, delivery_status);
CREATE INDEX IF NOT EXISTS idx_orders_created     ON orders(created_at DESC);

CREATE TABLE IF NOT EXISTS admin_users (
  username       TEXT PRIMARY KEY,
  password_hash  TEXT NOT NULL,
  totp_secret    TEXT,
  totp_enabled   INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at  TEXT,
  last_login_ip  TEXT
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  token         TEXT PRIMARY KEY,
  username      TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  ip            TEXT,
  user_agent    TEXT,
  FOREIGN KEY (username) REFERENCES admin_users(username) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON admin_sessions(expires_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL DEFAULT (datetime('now')),
  actor       TEXT,                                    -- admin username, or 'system', or 'nowpayments'
  action      TEXT NOT NULL,                           -- LOGIN|APPROVE|REJECT|DELIVER|...
  target      TEXT,                                    -- order_id or username
  ip          TEXT,
  details     TEXT                                     -- JSON blob with extra context
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
`);

// Periodically purge expired sessions (best-effort).
function purgeExpiredSessions() {
  try {
    db.prepare('DELETE FROM admin_sessions WHERE expires_at < ?').run(Date.now());
  } catch (_) { /* ignore */ }
}
setInterval(purgeExpiredSessions, 60 * 1000).unref();

function logAudit({ actor, action, target = null, ip = null, details = null }) {
  try {
    db.prepare(
      'INSERT INTO audit_log (actor, action, target, ip, details) VALUES (?, ?, ?, ?, ?)'
    ).run(
      actor || 'system',
      action,
      target,
      ip,
      details ? JSON.stringify(details) : null
    );
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[audit] failed to log:', e.message);
  }
}

module.exports = { db, logAudit };
