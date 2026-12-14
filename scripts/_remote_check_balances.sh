#!/usr/bin/env bash
set -u
ENV=/root/backend/.env

echo "=== Addresses configured in .env ==="
grep -E '_ADDRESS=|MSTBL_CONTRACT=|CHAIN_ID=|DENOM=' "$ENV"
echo

CONTRACT=$(grep '^MSTBL_CONTRACT=' "$ENV" | cut -d= -f2)

echo "=== Native umstbl balances (Cosmos LCD :1317) ==="
for line in $(grep -E '_ADDRESS=' "$ENV"); do
  name=$(echo "$line" | cut -d= -f1)
  addr=$(echo "$line" | cut -d= -f2)
  echo "-- $name = $addr --"
  curl -s "http://localhost:1317/cosmos/bank/v1beta1/balances/$addr" | python3 -m json.tool 2>/dev/null || echo "  (LCD error)"
done
echo

echo "=== CW20 (MSTBL token) balances on contract $CONTRACT ==="
for line in $(grep -E '_ADDRESS=' "$ENV"); do
  name=$(echo "$line" | cut -d= -f1)
  addr=$(echo "$line" | cut -d= -f2)
  echo "-- $name = $addr --"
  /root/go/bin/wasmd query wasm contract-state smart "$CONTRACT" "{\"balance\":{\"address\":\"$addr\"}}" --node http://localhost:26657 --output json 2>&1 | head -5
done
echo

echo "=== Total CW20 supply ==="
/root/go/bin/wasmd query wasm contract-state smart "$CONTRACT" '{"token_info":{}}' --node http://localhost:26657 --output json 2>&1 | head -10
echo

echo "=== Public RPC reachable from outside? ==="
curl -s -o /dev/null -w "rpc.stbl.mstbl.com/status: %{http_code}\n" https://rpc.stbl.mstbl.com/status
curl -s -o /dev/null -w "api.stbl.mstbl.com/cosmos/bank/v1beta1/supply: %{http_code}\n" "https://api.stbl.mstbl.com/cosmos/bank/v1beta1/supply"
