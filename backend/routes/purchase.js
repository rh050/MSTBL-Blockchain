// Public purchase endpoints.
//
//   POST /api/purchase/quote
//     -> { orderId, payCurrency, payAmount, payAddress, mstblAmount, validUntil }
//     User picks a USDC network, our destination wasm address, and a USD amount.
//     We compute MSTBL from the current stage price, ask NOWPayments for a
//     deposit address (in the chosen currency), persist the order, and return.
//
//   GET /api/purchase/status?orderId=...
//     -> { np_status, delivery_status, txHash, ... }
//     Public read-only status for the buyer to poll.

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');

const { db, logAudit } = require('../lib/db');
const nowpayments = require('../lib/nowpayments');
const pricing = require('../lib/pricing');
const chain = require('../lib/chain');

const router = express.Router();

// Tighter rate limit on purchase initiation (quote = expensive: external call + DB write)
const quoteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 6, // per IP per minute
  standardHeaders: true,
  legacyHeaders: false,
});

// Networks we accept (NOWPayments currency codes).
// IMPORTANT: codes must match NOWPayments tickers exactly (see GET /v1/currencies).
//   - USDC on Ethereum is `usdc` (NOT `usdcerc20`).
//   - NOWPayments does NOT support USDC on Tron (TRC-20). USDT only on Tron.
// Override via env: PURCHASE_NETWORKS=usdc,usdcsol,usdcbsc,usdcmatic
const DEFAULT_NETWORKS = ['usdc', 'usdcsol', 'usdcbsc', 'usdcmatic', 'usdcarb', 'usdcop', 'usdcbase'];
function allowedNetworks() {
  const raw = process.env.PURCHASE_NETWORKS;
  if (!raw) return DEFAULT_NETWORKS;
  return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

function newOrderId() {
  return 'ord_' + crypto.randomBytes(12).toString('hex');
}

router.get('/networks', (req, res) => {
  res.json({
    networks: allowedNetworks(),
    labels: {
      usdc:       'USDC on Ethereum (ERC-20)',
      usdcsol:    'USDC on Solana',
      usdcbsc:    'USDC on BNB Chain (BEP-20)',
      usdcmatic:  'USDC on Polygon',
      usdcarb:    'USDC on Arbitrum',
      usdcop:     'USDC on Optimism',
      usdcbase:   'USDC on Base',
      usdcalgo:   'USDC on Algorand',
      usdcarc20:  'USDC on Avalanche C-Chain',
      usdcxlm:    'USDC on Stellar',
    },
  });
});

router.get('/price', (req, res) => {
  const stage = pricing.getCurrentStage();
  const stages = pricing.getStages();
  res.json({
    currentStage: stage.stage,
    stagePrice: stage.price,
    nextStagePrice: stages[stages.findIndex(s => s.stage === stage.stage) + 1]?.price || null,
    allStages: stages,
  });
});

router.post('/quote', quoteLimiter, async (req, res) => {
  try {
    const { usdAmount, userAddress, payCurrency } = req.body || {};

    // Input validation
    const usd = Number(usdAmount);
    if (!isFinite(usd) || usd < 1 || usd > 1_000_000) {
      return res.status(400).json({ error: 'usdAmount must be a number between 1 and 1,000,000' });
    }
    if (!chain.isValidWasmAddress(userAddress)) {
      return res.status(400).json({ error: 'userAddress must be a valid wasm1... bech32 address' });
    }
    const networks = allowedNetworks();
    if (!networks.includes(String(payCurrency || '').toLowerCase())) {
      return res.status(400).json({ error: `payCurrency must be one of: ${networks.join(', ')}` });
    }

    const q = pricing.quote(usd);
    const orderId = newOrderId();

    // Public IPN URL — Caddy proxies api.stbl.mstbl.com/api/purchase/ipn to us.
    const ipnUrl = process.env.PURCHASE_IPN_URL || 'https://api.stbl.mstbl.com/api/purchase/ipn';
    const publicSite = process.env.PUBLIC_SITE_URL || 'https://mstbl.com';

    // Step 1: create a hosted invoice. NOWPayments will give us an invoice_url
    // (a fully-hosted payment page with QR codes, wallet deeplinks, etc.).
    const invoice = await nowpayments.createInvoice({
      priceAmountUsd: usd,
      orderId,
      orderDescription: `MSTBL purchase: ${q.mstblAmount.toFixed(6)} MSTBL @ $${q.pricePerMstblUsd}`,
      ipnCallbackUrl: ipnUrl,
      successUrl: `${publicSite}/?order=${orderId}&status=success`,
      cancelUrl: `${publicSite}/?order=${orderId}&status=cancel`,
    });

    // Step 2: pin the invoice to the chosen pay_currency so we get a stable
    // pay_address + pay_amount we can display in our own UI as well.
    const payment = await nowpayments.createInvoicePayment({
      invoiceId: invoice.id,
      payCurrency: payCurrency.toLowerCase(),
    });

    // NOWPayments returns: payment_id, pay_address, pay_amount, pay_currency,
    // price_amount, price_currency, payment_status, order_id, ...
    const validUntil = new Date(Date.now() + 30 * 60 * 1000).toISOString(); // 30 min

    db.prepare(`
      INSERT INTO orders (
        order_id, np_payment_id, user_wasm_address, user_ip,
        usd_amount, mstbl_micro, price_per_mstbl,
        pay_currency, pay_amount, pay_address,
        np_status, quote_valid_until
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      orderId,
      String(payment.payment_id),
      userAddress,
      req.ip,
      usd,
      q.mstblMicro,
      q.pricePerMstblUsd,
      payment.pay_currency,
      String(payment.pay_amount),
      payment.pay_address,
      payment.payment_status || 'waiting',
      validUntil
    );

    logAudit({
      actor: 'public',
      action: 'QUOTE_CREATED',
      target: orderId,
      ip: req.ip,
      details: {
        np_payment_id: String(payment.payment_id),
        usd, mstbl_micro: q.mstblMicro, pay_currency: payment.pay_currency,
      },
    });

    res.json({
      orderId,
      payAddress: payment.pay_address,
      payAmount: String(payment.pay_amount),
      payCurrency: payment.pay_currency,
      priceCurrency: 'USD',
      priceAmount: usd,
      mstblAmount: q.mstblAmount,
      mstblMicro: q.mstblMicro,
      pricePerMstblUsd: q.pricePerMstblUsd,
      stage: q.stage,
      validUntil,
      invoiceUrl: invoice.invoice_url || null,
      invoiceId: invoice.id || null,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[POST /api/purchase/quote]', err.message);
    // Surface common NOWPayments errors in a user-friendly way.
    const msg = err.message || '';
    if (/AMOUNT_MINIMAL_ERROR|less than minimal/i.test(msg)) {
      return res.status(400).json({
        error: 'The USD amount is below the minimum for this network. Please increase the amount or pick a cheaper-fee network (e.g. Solana, BSC, Polygon).',
        detail: msg,
        code: 'AMOUNT_MINIMAL',
      });
    }
    if (/Currency .* was not found/i.test(msg)) {
      return res.status(400).json({
        error: 'Selected payment network is not supported. Please pick another.',
        detail: msg,
        code: 'CURRENCY_NOT_FOUND',
      });
    }
    res.status(502).json({ error: 'Failed to create payment quote', detail: msg });
  }
});

router.get('/status', (req, res) => {
  const orderId = String(req.query.orderId || '');
  if (!/^ord_[0-9a-f]{24}$/.test(orderId)) {
    return res.status(400).json({ error: 'Invalid orderId' });
  }
  const row = db.prepare(`
    SELECT order_id, np_status, delivery_status, delivery_tx_hash,
           usd_amount, mstbl_micro, pay_currency, pay_amount, pay_address,
           created_at, quote_valid_until, paid_at, delivered_at
    FROM orders WHERE order_id = ?
  `).get(orderId);
  if (!row) return res.status(404).json({ error: 'Order not found' });
  res.json(row);
});

module.exports = router;
