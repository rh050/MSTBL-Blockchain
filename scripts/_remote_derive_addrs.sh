#!/usr/bin/env bash
# Derive addresses from the actual mnemonics and compare to .env
set -u
CREDS=/etc/credstore.encrypted

echo "=== Addresses CURRENTLY in .env (where the money is) ==="
grep -E '_ADDRESS=' /root/backend/.env
echo

echo "=== Addresses DERIVED from each mnemonic (what Keplr will show) ==="
for name in SALE_WALLET_MNEMONIC TREASURY_MNEMONIC VALIDATOR_MNEMONIC; do
  echo "-- $name --"
  MNEMONIC=$(systemd-creds decrypt "$CREDS/$name" -)
  WC=$(echo -n "$MNEMONIC" | wc -w)
  echo "   word count: $WC"
  # Try to import; suppress the actual mnemonic in output
  TMP_KR=$(mktemp -d)
  RESULT=$(echo "$MNEMONIC" | /root/go/bin/wasmd keys add tmpkey --recover --keyring-backend test --keyring-dir "$TMP_KR" --output json 2>&1)
  echo "   result: $(echo "$RESULT" | python3 -c 'import sys,json
try:
  d=json.loads(sys.stdin.read())
  print("address:",d.get("address","?"))
except Exception as e:
  print("ERROR:",sys.stdin.read()[:200] if False else str(e))' 2>&1 || echo "$RESULT" | head -3)"
  rm -rf "$TMP_KR"
  unset MNEMONIC
done
