// On-chain helpers for the millioncoins network.
//
// Provides:
//   sendMstbl(toAddress, microAmount, memo) -> { success, txHash, height }
//
// Uses cosmjs DirectSecp256k1HdWallet derived from SALE_WALLET_MNEMONIC.
// The mnemonic is expected to be in env (decrypted at process start by the
// `start-with-creds.sh` wrapper, which reads /etc/credstore.encrypted/*).
//
// IMPORTANT: this is the ONLY place we hold a signing key in memory at runtime.

const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');
const { SigningStargateClient, GasPrice } = require('@cosmjs/stargate');

const PREFIX = process.env.BECH32_PREFIX || 'wasm';
const DENOM = process.env.NATIVE_DENOM || process.env.DENOM || 'umstbl';
const CHAIN_ID = process.env.CHAIN_ID || 'millioncoins';
const RPC_LOCAL = process.env.CHAIN_RPC_LOCAL || 'http://localhost:26657';
const GAS_PRICE_STR = process.env.GAS_PRICE || `0.025${DENOM}`;
const COIN_TYPE = parseInt(process.env.COIN_TYPE || '118', 10);

let cachedClient = null;
let cachedSaleAddress = null;
let connecting = null;

function isValidWasmAddress(addr) {
  return typeof addr === 'string' && /^wasm1[0-9a-z]{38,58}$/.test(addr);
}

function isPositiveIntegerString(s) {
  return typeof s === 'string' && /^[1-9][0-9]{0,18}$/.test(s);
}

async function buildClient() {
  const mnemonic = process.env.SALE_WALLET_MNEMONIC;
  if (!mnemonic) throw new Error('SALE_WALLET_MNEMONIC not set in environment');

  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic.trim(), {
    prefix: PREFIX,
    hdPaths: undefined, // default m/44'/118'/0'/0/0
  });
  const accounts = await wallet.getAccounts();
  if (!accounts.length) throw new Error('No account derived from SALE_WALLET_MNEMONIC');
  const saleAddress = accounts[0].address;

  const expectedSale = process.env.SALE_ADDRESS;
  if (expectedSale && expectedSale !== saleAddress) {
    throw new Error(
      `Derived sale address (${saleAddress}) does not match env SALE_ADDRESS (${expectedSale}). ` +
      `Refusing to start to avoid sending funds from the wrong wallet.`
    );
  }

  const gasPrice = GasPrice.fromString(GAS_PRICE_STR);
  const client = await SigningStargateClient.connectWithSigner(RPC_LOCAL, wallet, { gasPrice });

  cachedClient = client;
  cachedSaleAddress = saleAddress;
  return { client, saleAddress };
}

async function getClient() {
  if (cachedClient && cachedSaleAddress) return { client: cachedClient, saleAddress: cachedSaleAddress };
  if (!connecting) {
    connecting = buildClient().catch((err) => {
      connecting = null;
      throw err;
    });
  }
  return connecting;
}

async function getSaleBalance() {
  const { client, saleAddress } = await getClient();
  const bal = await client.getBalance(saleAddress, DENOM);
  return { address: saleAddress, denom: DENOM, amount: bal.amount };
}

// Send native MSTBL (umstbl) from the sale wallet.
// `microAmount` is a string of integer umstbl.
async function sendMstbl({ toAddress, microAmount, memo }) {
  if (!isValidWasmAddress(toAddress)) {
    throw new Error(`Invalid destination address: ${toAddress}`);
  }
  if (!isPositiveIntegerString(microAmount)) {
    throw new Error(`Invalid microAmount: ${microAmount}`);
  }

  const { client, saleAddress } = await getClient();

  // Check available balance before signing — fail fast.
  const bal = await client.getBalance(saleAddress, DENOM);
  if (BigInt(bal.amount) < BigInt(microAmount) + BigInt('10000') /* keep room for fee */) {
    throw new Error(
      `Sale wallet has insufficient ${DENOM}: have ${bal.amount}, need ${microAmount} + fee`
    );
  }

  const result = await client.sendTokens(
    saleAddress,
    toAddress,
    [{ denom: DENOM, amount: microAmount }],
    'auto',
    memo || 'MSTBL purchase delivery'
  );

  if (result.code !== 0) {
    throw new Error(`Tx failed: code=${result.code} log=${result.rawLog}`);
  }

  return {
    success: true,
    txHash: result.transactionHash,
    height: result.height,
    gasUsed: result.gasUsed?.toString?.() || null,
    gasWanted: result.gasWanted?.toString?.() || null,
  };
}

module.exports = {
  CHAIN_ID,
  DENOM,
  PREFIX,
  isValidWasmAddress,
  isPositiveIntegerString,
  getClient,
  getSaleBalance,
  sendMstbl,
};
