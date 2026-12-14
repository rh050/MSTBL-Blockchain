#!/usr/bin/env bash
# Decrypt mnemonics from /etc/credstore.encrypted/ into environment, then exec node.
# Owned by root, mode 700. systemd-creds host-bound encryption (no TPM available).
set -e

CREDS_DIR=/etc/credstore.encrypted

# Read each encrypted credential and export it. systemd-creds outputs the
# plaintext to stdout; we capture into a variable that lives only in this
# process tree.
export SALE_WALLET_MNEMONIC="$(systemd-creds decrypt "$CREDS_DIR/SALE_WALLET_MNEMONIC" -)"
export TREASURY_MNEMONIC="$(systemd-creds decrypt "$CREDS_DIR/TREASURY_MNEMONIC" -)"
export VALIDATOR_MNEMONIC="$(systemd-creds decrypt "$CREDS_DIR/VALIDATOR_MNEMONIC" -)"

# Optional credentials (won't fail boot if missing — needed only after
# encrypting NOWPayments / admin secrets via systemd-creds encrypt).
if [ -f "$CREDS_DIR/NOWPAYMENTS_API_KEY" ]; then
  export NOWPAYMENTS_API_KEY="$(systemd-creds decrypt "$CREDS_DIR/NOWPAYMENTS_API_KEY" -)"
fi
if [ -f "$CREDS_DIR/NOWPAYMENTS_IPN_SECRET" ]; then
  export NOWPAYMENTS_IPN_SECRET="$(systemd-creds decrypt "$CREDS_DIR/NOWPAYMENTS_IPN_SECRET" -)"
fi
if [ -f "$CREDS_DIR/ADMIN_BOOTSTRAP_PASSWORD" ]; then
  export ADMIN_BOOTSTRAP_PASSWORD="$(systemd-creds decrypt "$CREDS_DIR/ADMIN_BOOTSTRAP_PASSWORD" -)"
fi
if [ -f "$CREDS_DIR/ADMIN_SESSION_SECRET" ]; then
  export ADMIN_SESSION_SECRET="$(systemd-creds decrypt "$CREDS_DIR/ADMIN_SESSION_SECRET" -)"
fi

# Sanity: bail loudly if any decrypt yielded empty
if [ -z "${SALE_WALLET_MNEMONIC:-}" ] || [ -z "${TREASURY_MNEMONIC:-}" ] || [ -z "${VALIDATOR_MNEMONIC:-}" ]; then
  echo "FATAL: one or more mnemonic credentials failed to decrypt" >&2
  exit 1
fi

# Hand off to node. exec replaces this shell so the only process holding the
# secrets in its environ is the node process itself.
cd /root/backend
exec /usr/bin/node simple-treasury-service.js
