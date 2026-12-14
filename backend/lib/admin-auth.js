// Admin authentication: bcrypt password + TOTP (RFC 6238) + cookie sessions.
//
// First-boot bootstrap:
//   On startup, if there are no admin_users, we look for ADMIN_BOOTSTRAP_PASSWORD
//   in env. If set, create user `admin` with that password and require TOTP
//   enrollment on first login. After enrollment, ADMIN_BOOTSTRAP_PASSWORD must be
//   removed from env (the password is now in the DB hashed).

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { authenticator } = require('otplib');
const QRCode = require('qrcode');
const { db, logAudit } = require('./db');

authenticator.options = { window: 1, step: 30 }; // ±30s window

const SESSION_TTL_MS = parseInt(process.env.ADMIN_SESSION_TTL_MS || String(8 * 60 * 60 * 1000), 10); // 8h
const BCRYPT_ROUNDS = 12;

function bootstrap() {
  const row = db.prepare('SELECT COUNT(*) AS n FROM admin_users').get();
  if (row.n > 0) return;

  const initialPw = process.env.ADMIN_BOOTSTRAP_PASSWORD;
  if (!initialPw) {
    // eslint-disable-next-line no-console
    console.warn(
      '[admin-auth] No admin users yet, and ADMIN_BOOTSTRAP_PASSWORD is not set. ' +
      'Set it once to create the initial admin, then remove it.'
    );
    return;
  }
  const hash = bcrypt.hashSync(initialPw, BCRYPT_ROUNDS);
  db.prepare(
    'INSERT INTO admin_users (username, password_hash) VALUES (?, ?)'
  ).run('admin', hash);
  logAudit({
    actor: 'system',
    action: 'ADMIN_BOOTSTRAP_CREATED',
    target: 'admin',
    details: { hint: 'Initial admin created from ADMIN_BOOTSTRAP_PASSWORD' },
  });
  // eslint-disable-next-line no-console
  console.log('[admin-auth] Created initial admin user "admin". Now remove ADMIN_BOOTSTRAP_PASSWORD from env.');
}

function findUser(username) {
  return db.prepare('SELECT * FROM admin_users WHERE username = ?').get(username);
}

function verifyPassword(user, password) {
  if (!user || !user.password_hash) return false;
  try { return bcrypt.compareSync(password, user.password_hash); }
  catch { return false; }
}

function verifyTotp(user, code) {
  if (!user || !user.totp_secret || !user.totp_enabled) return false;
  if (!code || typeof code !== 'string') return false;
  try { return authenticator.verify({ token: code.replace(/\s+/g, ''), secret: user.totp_secret }); }
  catch { return false; }
}

// Begin TOTP enrollment — generate a new secret and otpauth URL for QR.
// The secret is stored on the user record but totp_enabled remains 0 until
// the user confirms with a valid code via `confirmTotpEnrollment`.
async function beginTotpEnrollment(username, issuer = 'MSTBL Admin') {
  const user = findUser(username);
  if (!user) throw new Error('user not found');
  const secret = authenticator.generateSecret();
  db.prepare('UPDATE admin_users SET totp_secret = ?, totp_enabled = 0 WHERE username = ?').run(secret, username);
  const otpauth = authenticator.keyuri(username, issuer, secret);
  const qrDataUrl = await QRCode.toDataURL(otpauth);
  return { secret, otpauth, qrDataUrl };
}

function confirmTotpEnrollment(username, code) {
  const user = findUser(username);
  if (!user) throw new Error('user not found');
  if (!user.totp_secret) throw new Error('enrollment not started');
  const ok = authenticator.verify({ token: code.replace(/\s+/g, ''), secret: user.totp_secret });
  if (!ok) return false;
  db.prepare('UPDATE admin_users SET totp_enabled = 1 WHERE username = ?').run(username);
  logAudit({ actor: username, action: '2FA_ENABLED', target: username });
  return true;
}

function createSession(username, { ip, userAgent } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  db.prepare(
    'INSERT INTO admin_sessions (token, username, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(token, username, now, now + SESSION_TTL_MS, ip || null, userAgent || null);
  db.prepare('UPDATE admin_users SET last_login_at = datetime(\'now\'), last_login_ip = ? WHERE username = ?').run(ip || null, username);
  return { token, expiresAt: now + SESSION_TTL_MS };
}

function destroySession(token) {
  db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(token);
}

function getSession(token) {
  if (!token) return null;
  const row = db.prepare('SELECT * FROM admin_sessions WHERE token = ?').get(token);
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(token);
    return null;
  }
  return row;
}

// Express middleware: require an authenticated admin session.
function requireAdmin(req, res, next) {
  // Read session token from secure HttpOnly cookie OR Authorization: Bearer
  const cookies = parseCookies(req.headers.cookie || '');
  const token = cookies['mstbl_admin'] || extractBearer(req.headers.authorization);
  const sess = getSession(token);
  if (!sess) return res.status(401).json({ error: 'Unauthorized' });
  req.adminUser = sess.username;
  req.adminSessionToken = token;
  next();
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  cookieHeader.split(/;\s*/).forEach((kv) => {
    const i = kv.indexOf('=');
    if (i < 0) return;
    const k = decodeURIComponent(kv.slice(0, i).trim());
    const v = decodeURIComponent(kv.slice(i + 1).trim());
    out[k] = v;
  });
  return out;
}

function extractBearer(authHeader) {
  if (!authHeader) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader);
  return m ? m[1] : null;
}

function sessionCookieString(token, { secure = true } = {}) {
  // HttpOnly + Secure + SameSite=Strict + Path=/api/admin
  const attrs = [
    `mstbl_admin=${encodeURIComponent(token)}`,
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

function clearCookieString() {
  return 'mstbl_admin=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict; Secure';
}

module.exports = {
  bootstrap,
  findUser,
  verifyPassword,
  verifyTotp,
  beginTotpEnrollment,
  confirmTotpEnrollment,
  createSession,
  destroySession,
  getSession,
  requireAdmin,
  parseCookies,
  sessionCookieString,
  clearCookieString,
  SESSION_TTL_MS,
};
