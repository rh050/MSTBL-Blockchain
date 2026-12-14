// 🎯 MSTBL Simple Treasury Service V2
// משתמש → USDC ל-Treasury → בדיקה ידנית → MSTBL מ-Sale Wallet

// Load .env (silently no-op if file missing). Must be first.
try { require('dotenv').config(); } catch (_) { /* dotenv optional */ }

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

// New modular pieces (NOWPayments + on-chain delivery + admin dashboard)
const purchaseRouter = require('./routes/purchase');
const ipnRouter      = require('./routes/ipn');
const adminRouter    = require('./routes/admin');
const adminAuth      = require('./lib/admin-auth');

// Bootstrap initial admin from ADMIN_BOOTSTRAP_PASSWORD if there are no users.
adminAuth.bootstrap();

const app = express();

// Trust the reverse proxy (Caddy) so rate-limit / req.ip uses the real client IP.
app.set('trust proxy', 1);

// Security headers
app.use(helmet({
  contentSecurityPolicy: false, // API only, no HTML
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

// Strict CORS - only allow our own origins. Override with ALLOWED_ORIGINS env (CSV).
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ||
  'https://mstbl.com,https://app.stbl.mstbl.com,https://admin.stbl.mstbl.com,http://localhost:3000')
  .split(',').map(s => s.trim()).filter(Boolean);

app.use(cors({
  origin(origin, cb) {
    // Allow same-origin / server-to-server (no Origin header)
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    // Silently deny — don't throw (avoids log spam from probing bots)
    return cb(null, false);
  },
  // credentials:true is required so the admin dashboard at admin.stbl.mstbl.com
  // can send the HttpOnly session cookie set by api.stbl.mstbl.com.
  credentials: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  maxAge: 600,
}));

// IPN router MUST be mounted BEFORE express.json() so its internal
// express.raw middleware can read the unparsed bytes (needed for HMAC
// signature verification against the exact body NOWPayments signed).
// IPN is exempt from the global rate limit — it has its own signature gate.
app.use('/api/purchase/ipn', ipnRouter);

app.use(express.json({ limit: '16kb' }));

// Global rate limit (per IP). Customize via RATE_LIMIT_MAX / RATE_LIMIT_WINDOW_MS.
const limiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
  max: parseInt(process.env.RATE_LIMIT_MAX || '60', 10),
  standardHeaders: true,
  legacyHeaders: false,
});
app.use(limiter);

// Stricter limit on sensitive POST endpoints (legacy)
const strictLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
});

// Public purchase API (quote, status, networks, price) — has its own tighter
// limiter on /quote, but inherits the global one too.
app.use('/api/purchase', purchaseRouter);

// Admin API (login, orders, approve/reject)
app.use('/api/admin', adminRouter);

// Health endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    service: 'MSTBL Treasury Service V2',
    timestamp: new Date().toISOString(),
    flow: 'User → USDC to Treasury → Manual verification → MSTBL from Sale',
    addresses: {
      treasury: process.env.TREASURY_ADDRESS || 'wasm14ye36mw96z3us3qlfytppkse7m7258egymvsuu',
      sale: 'wasm1rhj7ug3lvq2af559wu692jmjmwgnujuyy8f8fu'
    }
  });
});

// Public-facing aliases (Caddy proxies /api/treasury/* and /api/purchase/*).
const healthHandler = (req, res) => res.json({
  status: 'healthy',
  service: 'MSTBL Treasury Service V2',
  timestamp: new Date().toISOString(),
});
app.get('/api/treasury/health', healthHandler);
app.get('/api/purchase/health', healthHandler);

// Purchase info endpoint
app.get('/purchase-info', (req, res) => {
  res.json({
    step1: 'Send USDC to Treasury wallet: wasm14ye36mw96z3us3qlfytppkse7m7258egymvsuu',
    step2: 'MSTBL tokens will be sent from Sale wallet after confirmation',
    step3: 'Current price phases: $1, $10, $100, $1000',
    note: 'Transactions are processed manually for security'
  });
});

// Live stats endpoint for frontend compatibility. Backed by the pricing module.
const pricing = require('./lib/pricing');
app.get('/api/live-stats', (req, res) => {
  const stage = pricing.getCurrentStage();
  const stages = pricing.getStages();
  const nextStage = stages[stages.findIndex(s => s.stage === stage.stage) + 1];
  res.json({
    currentStage: stage.stage,
    stagePrice: stage.price,
    nextStagePrice: nextStage ? nextStage.price : null,
    tokensRemaining: stage.cap,
    totalSupply: 1_000_000,
    priceHistory: stages.map(s => ({ phase: s.stage, price: s.price, sold: 0, remaining: s.cap })),
  });
});

// Legacy endpoint for backward compatibility
app.get('/live-stats', (req, res) => {
  const stage = pricing.getCurrentStage();
  const stages = pricing.getStages();
  const nextStage = stages[stages.findIndex(s => s.stage === stage.stage) + 1];
  res.json({
    currentStage: stage.stage,
    stagePrice: stage.price,
    nextStagePrice: nextStage ? nextStage.price : null,
    tokensRemaining: stage.cap,
    totalSupply: 1_000_000,
  });
});

// Manual process endpoint for administrators
app.post(['/process-purchase', '/api/purchase/process-purchase'], strictLimiter, (req, res) => {
  // Require an admin token for any state-changing operation. The token is
  // configured server-side via ADMIN_API_TOKEN. If unset, the endpoint is
  // disabled (returns 503) to prevent unauthenticated abuse.
  const expected = process.env.ADMIN_API_TOKEN;
  if (!expected) {
    return res.status(503).json({ error: 'Endpoint disabled (ADMIN_API_TOKEN not configured)' });
  }
  const provided = req.get('x-admin-token');
  if (!provided || provided !== expected) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { txHash, amount, userAddress, expectedMstbl } = req.body || {};

  // Basic input validation
  const isValidHash = typeof txHash === 'string' && /^[A-Fa-f0-9]{40,80}$/.test(txHash);
  const isValidAddr = typeof userAddress === 'string' && /^wasm1[0-9a-z]{38,58}$/.test(userAddress);
  const isValidNum  = (v) => typeof v === 'number' && isFinite(v) && v >= 0 && v < 1e15;
  if (!isValidHash || !isValidAddr || !isValidNum(Number(amount)) || !isValidNum(Number(expectedMstbl))) {
    return res.status(400).json({ error: 'Invalid input' });
  }

  console.log(`📥 Manual purchase processing request:`);
  console.log(`  TX Hash: ${txHash}`);
  console.log(`  Amount: ${amount} USDC`);
  console.log(`  User: ${userAddress}`);
  console.log(`  Expected MSTBL: ${expectedMstbl}`);

  res.json({
    success: true,
    message: 'Purchase request received for manual processing',
    data: { txHash, amount, userAddress, expectedMstbl }
  });
});

// Dynamic USDC balance check with required amount
app.post(['/check-usdc-balance', '/api/purchase/check-usdc-balance'], strictLimiter, (req, res) => {
  const { address, requiredAmount } = req.body;

  // Mock response - in production, query blockchain for actual USDC balance
  const currentBalance = "0"; // Would query actual balance from blockchain
  const required = parseFloat(requiredAmount || "0");
  const current = parseFloat(currentBalance);
  const hasEnough = current >= required;

  res.json({
    address: address,
    currentBalance: currentBalance,
    requiredAmount: requiredAmount,
    hasEnoughUsdc: hasEnough,
    insufficientFunds: !hasEnough ? {
      title: "Insufficient USDC Balance",
      message: `You currently have ${current} USDC but need ${required} USDC to complete this purchase.`,
      current: current.toString(),
      required: required.toString(),
      deficit: (required - current).toString(),
      action: "Get USDC",
      instructions: "Buy USDC on Osmosis DEX or use Keplr Wallet"
    } : null
  });
});// USDC purchase guide endpoint
app.get('/usdc-guide', (req, res) => {
  res.json({
    title: "How to get USDC for MSTBL purchase",
    subtitle: "Multiple ways to add USDC to your Keplr wallet:",
    methods: [
      {
        type: "DEX Purchase",
        title: "Buy USDC on Osmosis DEX",
        description: "Easiest way - Use Osmosis to swap other tokens for USDC",
        action: "Open Osmosis DEX",
        url: "https://app.osmosis.zone/",
        recommended: true
      },
      {
        type: "Keplr Wallet",
        title: "Use Keplr Wallet",
        description: "Open Keplr wallet and look for buy/swap options",
        action: "Open Keplr Wallet",
        url: "https://wallet.keplr.app/"
      },
      {
        type: "Bridge Transfer",
        title: "Bridge USDC from other networks",
        description: "Transfer USDC from Ethereum, Polygon, or other chains",
        services: ["Axelar Bridge", "Gravity Bridge", "IBC Bridge"]
      },
      {
        type: "Exchange",
        title: "Central Exchanges",
        description: "Buy USDC on centralized exchanges and withdraw to Cosmos",
        services: ["Binance", "Coinbase", "Kraken"]
      }
    ],
    important: "Make sure USDC is on the Cosmos/STBL network before attempting purchase"
  });
}); const PORT = process.env.PORT || 3002;
const HOST = process.env.HOST || '0.0.0.0';

app.listen(PORT, HOST, () => {
  console.log(`🚀 MSTBL Simple Treasury Service V2 running on ${HOST}:${PORT}`);
  console.log(`📍 Health: http://localhost:${PORT}/health`);
  console.log(`📊 Info: http://localhost:${PORT}/purchase-info`);
  console.log(`🏦 Treasury: ${process.env.TREASURY_ADDRESS || 'wasm14ye36mw96z3us3qlfytppkse7m7258egymvsuu'}`);
  console.log(`💎 Manual processing endpoint: POST /process-purchase`);
  console.log(`🌐 Cloud Run will map this to external port automatically`);
});

module.exports = app;
