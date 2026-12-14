// Admin API.
//
//   POST /api/admin/login               { username, password, totp? }
//   POST /api/admin/2fa/setup           (auth) -> { qrDataUrl, otpauth }
//   POST /api/admin/2fa/confirm         (auth) { code } -> { enabled: true }
//   POST /api/admin/logout              (auth)
//   GET  /api/admin/me                  (auth) -> { username, totp_enabled }
//   GET  /api/admin/orders              (auth) ?status=pending|all -> list
//   GET  /api/admin/orders/:orderId     (auth) -> single
//   POST /api/admin/orders/:orderId/approve   (auth) { totp } -> deliver MSTBL
//   POST /api/admin/orders/:orderId/reject    (auth) { totp, reason }
//   POST /api/admin/orders/:orderId/refresh   (auth) -> re-query NOWPayments
//   GET  /api/admin/sale-balance        (auth) -> on-chain balance of sale wallet
//   GET  /api/admin/audit               (auth) ?limit=100 -> recent audit log

const express = require('express');
const rateLimit = require('express-rate-limit');

const { db, logAudit } = require('../lib/db');
const auth = require('../lib/admin-auth');
const nowpayments = require('../lib/nowpayments');
const chain = require('../lib/chain');
const ipn = require('./ipn');

const router = express.Router();

// Stricter rate limit for login (anti brute-force). Tracks per-IP.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
});

router.post('/login', loginLimiter, (req, res) => {
  const { username, password, totp } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'username and password required' });
  }
  const user = auth.findUser(username);
  if (!user || !auth.verifyPassword(user, password)) {
    logAudit({ actor: username || '?', action: 'LOGIN_FAIL', ip: req.ip });
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  if (user.totp_enabled) {
    if (!totp || !auth.verifyTotp(user, totp)) {
      logAudit({ actor: username, action: 'LOGIN_FAIL_2FA', ip: req.ip });
      return res.status(401).json({ error: '2FA code required or invalid', needs_totp: true });
    }
  }
  const session = auth.createSession(user.username, { ip: req.ip, userAgent: req.get('user-agent') });
  logAudit({ actor: user.username, action: 'LOGIN_SUCCESS', ip: req.ip });
  res.setHeader('Set-Cookie', auth.sessionCookieString(session.token));
  res.json({
    ok: true,
    username: user.username,
    totp_enabled: !!user.totp_enabled,
    must_enroll_totp: !user.totp_enabled,
    expires_at: session.expiresAt,
  });
});

router.post('/logout', auth.requireAdmin, (req, res) => {
  auth.destroySession(req.adminSessionToken);
  logAudit({ actor: req.adminUser, action: 'LOGOUT', ip: req.ip });
  res.setHeader('Set-Cookie', auth.clearCookieString());
  res.json({ ok: true });
});

router.get('/me', auth.requireAdmin, (req, res) => {
  const u = auth.findUser(req.adminUser);
  res.json({ username: u.username, totp_enabled: !!u.totp_enabled, last_login_at: u.last_login_at });
});

router.post('/2fa/setup', auth.requireAdmin, async (req, res) => {
  try {
    const out = await auth.beginTotpEnrollment(req.adminUser);
    res.json({ qrDataUrl: out.qrDataUrl, otpauth: out.otpauth });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post('/2fa/confirm', auth.requireAdmin, (req, res) => {
  const { code } = req.body || {};
  if (!code) return res.status(400).json({ error: 'code required' });
  const ok = auth.confirmTotpEnrollment(req.adminUser, String(code));
  if (!ok) return res.status(401).json({ error: 'Invalid code' });
  res.json({ ok: true, totp_enabled: true });
});

router.get('/orders', auth.requireAdmin, (req, res) => {
  const status = String(req.query.status || 'all');
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
  let rows;
  if (status === 'pending') {
    rows = db.prepare(`
      SELECT * FROM orders
      WHERE delivery_status IN ('pending','manual_pending','sending','failed','auto_approved')
        OR np_status NOT IN ('finished','expired','failed','refunded')
      ORDER BY created_at DESC LIMIT ?
    `).all(limit);
  } else if (status === 'manual') {
    rows = db.prepare(`
      SELECT * FROM orders WHERE delivery_status = 'manual_pending'
      ORDER BY created_at DESC LIMIT ?
    `).all(limit);
  } else if (status === 'delivered') {
    rows = db.prepare(`
      SELECT * FROM orders WHERE delivery_status = 'sent'
      ORDER BY delivered_at DESC LIMIT ?
    `).all(limit);
  } else {
    rows = db.prepare(`SELECT * FROM orders ORDER BY created_at DESC LIMIT ?`).all(limit);
  }
  res.json({ orders: rows, count: rows.length });
});

router.get('/orders/:orderId', auth.requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(req.params.orderId);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

router.post('/orders/:orderId/approve', auth.requireAdmin, async (req, res) => {
  const { totp } = req.body || {};
  const user = auth.findUser(req.adminUser);
  if (user.totp_enabled && !auth.verifyTotp(user, totp)) {
    return res.status(401).json({ error: '2FA code required to approve' });
  }
  const order = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(req.params.orderId);
  if (!order) return res.status(404).json({ error: 'Not found' });
  if (order.delivery_status === 'sent') {
    return res.status(409).json({ error: 'Already delivered', txHash: order.delivery_tx_hash });
  }
  if (order.np_status !== 'finished' && order.np_status !== 'confirmed' && order.np_status !== 'partially_paid') {
    return res.status(409).json({ error: `Payment not finished (np_status=${order.np_status})` });
  }
  // Mark approved then deliver async.
  db.prepare("UPDATE orders SET delivery_status = 'auto_approved', admin_actor = ? WHERE order_id = ?")
    .run(req.adminUser, order.order_id);
  logAudit({ actor: req.adminUser, action: 'APPROVE', target: order.order_id, ip: req.ip });

  const result = await ipn.deliverAsync(order.order_id, 'manual', req.adminUser);
  if (!result.ok) return res.status(500).json({ error: result.error });
  res.json({ ok: true, txHash: result.txHash });
});

router.post('/orders/:orderId/reject', auth.requireAdmin, (req, res) => {
  const { totp, reason } = req.body || {};
  const user = auth.findUser(req.adminUser);
  if (user.totp_enabled && !auth.verifyTotp(user, totp)) {
    return res.status(401).json({ error: '2FA code required to reject' });
  }
  const r = db.prepare(`
    UPDATE orders SET delivery_status = 'rejected', admin_actor = ?, notes = ?
    WHERE order_id = ? AND delivery_status NOT IN ('sent','sending')
  `).run(req.adminUser, String(reason || ''), req.params.orderId);
  if (r.changes === 0) return res.status(409).json({ error: 'Cannot reject (already delivered or in-flight)' });
  logAudit({ actor: req.adminUser, action: 'REJECT', target: req.params.orderId, ip: req.ip, details: { reason } });
  res.json({ ok: true });
});

router.post('/orders/:orderId/refresh', auth.requireAdmin, async (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(req.params.orderId);
  if (!order) return res.status(404).json({ error: 'Not found' });
  if (!order.np_payment_id) return res.status(400).json({ error: 'No NOWPayments id on order' });
  try {
    const fresh = await nowpayments.getPayment(order.np_payment_id);
    db.prepare('UPDATE orders SET np_status = ? WHERE order_id = ?')
      .run(fresh.payment_status || order.np_status, order.order_id);
    logAudit({ actor: req.adminUser, action: 'REFRESH', target: order.order_id, details: { np_status: fresh.payment_status } });
    res.json({ ok: true, payment: fresh });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

router.get('/sale-balance', auth.requireAdmin, async (req, res) => {
  try {
    const bal = await chain.getSaleBalance();
    res.json({ address: bal.address, denom: bal.denom, amount: bal.amount, mstbl: (parseInt(bal.amount) / 1_000_000).toFixed(6) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

router.get('/audit', auth.requireAdmin, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
  res.json({ entries: rows });
});

module.exports = router;
