// NOWPayments IPN webhook endpoint.
//
// NOWPayments POSTs JSON to this URL whenever a payment changes state.
// We verify the HMAC-SHA512 signature, then update our DB. If the payment is
// `finished` AND the order is within the auto-approve threshold, we deliver
// MSTBL immediately. Otherwise we queue the order for manual admin review.

const express = require('express');
const { db, logAudit } = require('../lib/db');
const nowpayments = require('../lib/nowpayments');
const chain = require('../lib/chain');

const router = express.Router();

const AUTO_APPROVE_USD_MAX = Number(process.env.AUTO_APPROVE_USD_MAX || '1001');

// Express must hand us the *raw* body (Buffer) so we can verify the signature
// against the exact bytes NOWPayments signed. We mount express.raw on this
// router below, and parse manually.
router.use(express.raw({ type: 'application/json', limit: '64kb' }));

function ipnHandler(req, res) {
  const sig = req.get('x-nowpayments-sig') || req.get('X-Nowpayments-Sig');
  const raw = req.body && req.body.length ? req.body.toString('utf8') : '';

  if (!raw) {
    return res.status(400).json({ error: 'Empty body' });
  }

  let payload;
  try { payload = JSON.parse(raw); }
  catch { return res.status(400).json({ error: 'Invalid JSON' }); }

  let valid = false;
  try { valid = nowpayments.verifyIpnSignature(payload, sig); }
  catch (e) {
    // eslint-disable-next-line no-console
    console.error('[IPN] signature check failed:', e.message);
    return res.status(500).json({ error: 'Server cannot verify (missing secret?)' });
  }

  if (!valid) {
    logAudit({
      actor: 'nowpayments',
      action: 'IPN_BAD_SIGNATURE',
      ip: req.ip,
      details: { payload_keys: Object.keys(payload || {}) },
    });
    return res.status(401).json({ error: 'Bad signature' });
  }

  const {
    payment_id, order_id, payment_status, pay_address, pay_currency,
    actually_paid, price_amount, price_currency,
  } = payload;

  const orderRow = db.prepare(
    'SELECT * FROM orders WHERE order_id = ? OR np_payment_id = ?'
  ).get(order_id, String(payment_id));

  if (!orderRow) {
    logAudit({
      actor: 'nowpayments',
      action: 'IPN_UNKNOWN_ORDER',
      target: order_id || String(payment_id),
      details: payload,
    });
    return res.status(404).json({ error: 'Unknown order' });
  }

  // Persist the new status (idempotent).
  db.prepare(`
    UPDATE orders SET np_status = ?,
      pay_address = COALESCE(?, pay_address),
      pay_currency = COALESCE(?, pay_currency),
      paid_at = CASE WHEN ? = 'finished' AND paid_at IS NULL THEN datetime('now') ELSE paid_at END
    WHERE order_id = ?
  `).run(
    payment_status || orderRow.np_status,
    pay_address || null,
    pay_currency || null,
    payment_status || '',
    orderRow.order_id
  );

  logAudit({
    actor: 'nowpayments',
    action: 'IPN_RECEIVED',
    target: orderRow.order_id,
    details: { status: payment_status, actually_paid, price_amount, price_currency },
  });

  // Trigger delivery if the payment is finished and amount matches expected.
  if (payment_status === 'finished') {
    const refreshed = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderRow.order_id);

    // Don't re-deliver
    if (refreshed.delivery_status === 'sent' || refreshed.delivery_status === 'sending') {
      return res.json({ ok: true, note: 'already delivered or in-flight' });
    }

    // Sanity: actually_paid >= pay_amount * (1 - tolerance)
    const expected = Number(refreshed.pay_amount);
    const paid = Number(actually_paid);
    const tolerance = 0.01; // 1%
    if (!isFinite(paid) || paid < expected * (1 - tolerance)) {
      db.prepare(
        'UPDATE orders SET delivery_status = ?, delivery_error = ? WHERE order_id = ?'
      ).run('manual_pending', `actually_paid (${paid}) below expected (${expected})`, refreshed.order_id);
      logAudit({
        actor: 'system',
        action: 'DELIVERY_HELD_UNDERPAY',
        target: refreshed.order_id,
        details: { expected, paid },
      });
      return res.json({ ok: true, note: 'held for review (underpay)' });
    }

    // Auto-approve threshold check
    if (Number(refreshed.usd_amount) > AUTO_APPROVE_USD_MAX) {
      db.prepare(
        'UPDATE orders SET delivery_status = ? WHERE order_id = ? AND delivery_status IN (\'pending\',\'manual_pending\')'
      ).run('manual_pending', refreshed.order_id);
      logAudit({
        actor: 'system',
        action: 'DELIVERY_HELD_OVER_THRESHOLD',
        target: refreshed.order_id,
        details: { usd: refreshed.usd_amount, threshold: AUTO_APPROVE_USD_MAX },
      });
      return res.json({ ok: true, note: `held for manual approval (>${AUTO_APPROVE_USD_MAX} USD)` });
    }

    // Auto-deliver. Fire-and-forget so we can ack the IPN quickly.
    deliverAsync(refreshed.order_id, 'auto').catch((e) => {
      // eslint-disable-next-line no-console
      console.error('[IPN] auto-deliver failed:', e.message);
    });
    return res.json({ ok: true, note: 'auto-delivery dispatched' });
  }

  return res.json({ ok: true });
}

// Mounted under both /api/purchase/ipn AND /ipn for flexibility.
router.post('/', ipnHandler);

// Atomic state machine helper to prevent double-delivery races.
async function deliverAsync(orderId, mode /* 'auto' | 'manual' */, actor) {
  const claimed = db.prepare(
    "UPDATE orders SET delivery_status = 'sending', delivery_attempts = delivery_attempts + 1 " +
    "WHERE order_id = ? AND delivery_status IN ('pending','manual_pending','auto_approved')"
  ).run(orderId);

  if (claimed.changes === 0) {
    return { ok: false, error: 'order not in a deliverable state' };
  }

  const order = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId);

  try {
    const result = await chain.sendMstbl({
      toAddress: order.user_wasm_address,
      microAmount: order.mstbl_micro,
      memo: `MSTBL order ${order.order_id}`,
    });
    db.prepare(`
      UPDATE orders SET delivery_status = 'sent', delivery_tx_hash = ?,
        delivered_at = datetime('now'), admin_actor = ?, delivery_error = NULL
      WHERE order_id = ?
    `).run(result.txHash, actor || (mode === 'auto' ? 'system' : null), orderId);
    logAudit({
      actor: actor || (mode === 'auto' ? 'system' : 'unknown'),
      action: mode === 'auto' ? 'DELIVERY_AUTO_SUCCESS' : 'DELIVERY_MANUAL_SUCCESS',
      target: orderId,
      details: { txHash: result.txHash, height: result.height, micro: order.mstbl_micro },
    });
    return { ok: true, txHash: result.txHash };
  } catch (err) {
    db.prepare(`
      UPDATE orders SET delivery_status = 'failed', delivery_error = ?
      WHERE order_id = ?
    `).run(err.message.slice(0, 500), orderId);
    logAudit({
      actor: actor || (mode === 'auto' ? 'system' : 'unknown'),
      action: 'DELIVERY_FAILED',
      target: orderId,
      details: { error: err.message },
    });
    return { ok: false, error: err.message };
  }
}

module.exports = router;
module.exports.deliverAsync = deliverAsync;
