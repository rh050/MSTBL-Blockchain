// Stage-based MSTBL pricing.
// Source of truth lives in env so price changes don't require a code release.
//
// MSTBL_STAGES (default below) - JSON array of stages, in increasing price order:
//   [{ "stage": 1, "price": 1.00,   "cap": 62500 },
//    { "stage": 2, "price": 10.00,  "cap": 62500 },
//    { "stage": 3, "price": 100.00, "cap": 62500 },
//    { "stage": 4, "price": 1000.00,"cap": 62500 }]
//
// `cap` is per-stage MSTBL supply allocated. When cap is reached we move to next.

const DEFAULT_STAGES = [
  { stage: 1, price: 1.00,    cap: 62500 },
  { stage: 2, price: 10.00,   cap: 62500 },
  { stage: 3, price: 100.00,  cap: 62500 },
  { stage: 4, price: 1000.00, cap: 62500 },
];

function getStages() {
  const raw = process.env.MSTBL_STAGES;
  if (!raw) return DEFAULT_STAGES;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_STAGES;
    return parsed;
  } catch {
    return DEFAULT_STAGES;
  }
}

function getCurrentStage() {
  // For now we trust an env-pinned current stage. Future enhancement: derive
  // from on-chain sold counter.
  const idx = parseInt(process.env.MSTBL_CURRENT_STAGE || '1', 10) - 1;
  const stages = getStages();
  return stages[Math.max(0, Math.min(idx, stages.length - 1))];
}

function currentPriceUsd() {
  return getCurrentStage().price;
}

function quote(usdAmount) {
  const price = currentPriceUsd();
  const usd = Number(usdAmount);
  if (!isFinite(usd) || usd <= 0) throw new Error('Invalid USD amount');
  const mstbl = usd / price;
  const microStr = BigInt(Math.round(mstbl * 1_000_000)).toString();
  return {
    pricePerMstblUsd: price,
    usdAmount: usd,
    mstblAmount: mstbl,
    mstblMicro: microStr,
    stage: getCurrentStage().stage,
  };
}

module.exports = { getStages, getCurrentStage, currentPriceUsd, quote };
