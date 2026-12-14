// Wrapper around NOWPayments REST API + IPN signature verifier.
//
// Docs: https://documenter.getpostman.com/view/7907941/2s93JusNJt
//
// Environment:
//   NOWPAYMENTS_API_KEY    - required
//   NOWPAYMENTS_IPN_SECRET - required (for webhook verification)
//   NOWPAYMENTS_BASE_URL   - defaults to https://api.nowpayments.io

const crypto = require('crypto');

const BASE_URL = process.env.NOWPAYMENTS_BASE_URL || 'https://api.nowpayments.io';

function getApiKey() {
  const k = process.env.NOWPAYMENTS_API_KEY;
  if (!k) throw new Error('NOWPAYMENTS_API_KEY is not configured');
  return k;
}

function getIpnSecret() {
  const s = process.env.NOWPAYMENTS_IPN_SECRET;
  if (!s) throw new Error('NOWPAYMENTS_IPN_SECRET is not configured');
  return s;
}

async function npFetch(path, { method = 'GET', body } = {}) {
  const url = `${BASE_URL}${path}`;
  const headers = {
    'x-api-key': getApiKey(),
    'Accept': 'application/json',
  };
  if (body) headers['Content-Type'] = 'application/json';

  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`NOWPayments ${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

// GET /v1/status — quick liveness check
async function status() {
  return npFetch('/v1/status');
}

// GET /v1/currencies — list of supported currencies (for the merchant)
async function listCurrencies() {
  return npFetch('/v1/currencies');
}

// GET /v1/merchant/coins — list of currencies enabled in the merchant's store
async function listMerchantCoins() {
  return npFetch('/v1/merchant/coins');
}

// POST /v1/estimate — convert price to exact pay amount in target currency
//   query params: amount, currency_from (usd/eur/etc), currency_to (e.g. usdcerc20)
async function estimatePrice({ amount, currencyFrom, currencyTo }) {
  const q = new URLSearchParams({
    amount: String(amount),
    currency_from: currencyFrom,
    currency_to: currencyTo,
  });
  return npFetch(`/v1/estimate?${q.toString()}`);
}

// POST /v1/payment — create a payment (deposit address). User sends crypto to
// `pay_address`; we get notified via IPN when the payment is detected/confirmed.
//
// We provide:
//   price_amount       - amount in USD
//   price_currency     - "usd"
//   pay_currency       - e.g. "usdcerc20"
//   order_id           - our internal order id
//   order_description  - human-readable string
//   ipn_callback_url   - https URL to our /api/purchase/ipn endpoint
//
// NOTE: NOWPayments will only accept the *exact* pay_amount they returned.
// Any over/under-pay is reported as partially_paid in IPN.
async function createPayment({
  priceAmountUsd,
  payCurrency,
  orderId,
  orderDescription,
  ipnCallbackUrl,
}) {
  return npFetch('/v1/payment', {
    method: 'POST',
    body: {
      price_amount: priceAmountUsd,
      price_currency: 'usd',
      pay_currency: payCurrency,
      order_id: orderId,
      order_description: orderDescription,
      ipn_callback_url: ipnCallbackUrl,
    },
  });
}

// GET /v1/payment/{id} — current status of a payment
async function getPayment(paymentId) {
  return npFetch(`/v1/payment/${encodeURIComponent(paymentId)}`);
}

// POST /v1/invoice — create a hosted invoice (returns invoice_url with full UI)
//   price_amount, price_currency (usd), order_id, order_description,
//   ipn_callback_url, success_url, cancel_url
async function createInvoice({
  priceAmountUsd,
  orderId,
  orderDescription,
  ipnCallbackUrl,
  successUrl,
  cancelUrl,
}) {
  return npFetch('/v1/invoice', {
    method: 'POST',
    body: {
      price_amount: priceAmountUsd,
      price_currency: 'usd',
      order_id: orderId,
      order_description: orderDescription,
      ipn_callback_url: ipnCallbackUrl,
      success_url: successUrl,
      cancel_url: cancelUrl,
      is_fee_paid_by_user: false,
    },
  });
}

// POST /v1/invoice-payment — attach a specific pay_currency to an invoice and
// get back a real pay_address + pay_amount (still routed via the invoice).
async function createInvoicePayment({ invoiceId, payCurrency }) {
  return npFetch('/v1/invoice-payment', {
    method: 'POST',
    body: {
      iid: invoiceId,
      pay_currency: payCurrency,
      order_description: undefined,
    },
  });
}

// IPN signature verification.
// NOWPayments signs the IPN body with HMAC-SHA512 using the IPN secret.
// The signature is sent in header `x-nowpayments-sig`.
// The signed payload is the request body, serialized with keys sorted
// alphabetically (with sorted nested objects). Whitespace must match what
// NOWPayments produces — easiest is to sort + JSON.stringify ourselves.
function sortedStringify(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return '[' + obj.map(sortedStringify).join(',') + ']';
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + sortedStringify(obj[k])).join(',') + '}';
}

function verifyIpnSignature(rawBodyOrObject, providedSig) {
  if (!providedSig) return false;
  let parsed;
  if (typeof rawBodyOrObject === 'string') {
    try { parsed = JSON.parse(rawBodyOrObject); } catch { return false; }
  } else {
    parsed = rawBodyOrObject;
  }
  const canonical = sortedStringify(parsed);
  const hmac = crypto.createHmac('sha512', getIpnSecret());
  hmac.update(canonical);
  const computed = hmac.digest('hex');
  // constant-time compare
  if (computed.length !== providedSig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(computed, 'utf8'), Buffer.from(providedSig, 'utf8'));
}

module.exports = {
  BASE_URL,
  status,
  listCurrencies,
  listMerchantCoins,
  estimatePrice,
  createPayment,
  getPayment,
  createInvoice,
  createInvoicePayment,
  verifyIpnSignature,
  // Exported for tests
  _sortedStringify: sortedStringify,
};
