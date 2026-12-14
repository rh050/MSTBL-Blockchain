#!/usr/bin/env bash
set +e
echo "=================================================================="
echo "1. wasmd version + enabled modules"
echo "=================================================================="
/root/go/bin/wasmd version 2>&1 | head -3
echo
echo "wasm module params (proves wasm module is enabled):"
curl -s http://localhost:1317/cosmwasm/wasm/v1/codes 2>&1 | python3 -m json.tool 2>/dev/null | head -10
echo
echo "Different endpoint - listing contracts by code id:"
for cid in 1 2 3 4 5; do
  r=$(curl -s "http://localhost:1317/cosmwasm/wasm/v1/code/$cid/contracts" 2>&1)
  echo "code_id=$cid -> $r" | head -c 200; echo
done

echo
echo "=================================================================="
echo "2. Direct query via wasmd binary (not REST)"
echo "=================================================================="
/root/go/bin/wasmd query wasm list-code --node tcp://localhost:26657 --output json 2>&1 | head -10
echo "---"
/root/go/bin/wasmd query wasm contract wasm14hj2tavq8fpesdwxxcu44rty3hh90vhujrvcmstl4zr3txmfvw9s0phg4d --node tcp://localhost:26657 2>&1 | head -5

echo
echo "=================================================================="
echo "3. Genesis state — was MSTBL designed as CW20 or native?"
echo "=================================================================="
GEN=/root/.wasmd/config/genesis.json
ls -la $GEN
echo "Size: $(stat -c %s $GEN) bytes"
echo
echo "--- wasm.codes in genesis ---"
python3 -c "import json; g=json.load(open('$GEN')); w=g['app_state'].get('wasm',{}); print('codes:',len(w.get('codes',[]))); print('contracts:',len(w.get('contracts',[]))); print('keys in wasm:',list(w.keys()))"
echo
echo "--- bank.balances in genesis ---"
python3 -c "import json; g=json.load(open('$GEN')); b=g['app_state']['bank']; print('total balances entries:',len(b.get('balances',[]))); print('supply:',b.get('supply')); print('denom_metadata:',b.get('denom_metadata'))"
echo
echo "--- first 3 balances ---"
python3 -c "import json; g=json.load(open('$GEN')); b=g['app_state']['bank']['balances']; [print(x) for x in b[:3]]"

echo
echo "=================================================================="
echo "4. Was there ever a CW20 contract instantiation in tx history?"
echo "=================================================================="
# Search for MsgInstantiateContract or MsgStoreCode in last 10000 blocks
curl -s "http://localhost:1317/cosmos/tx/v1beta1/txs?events=message.action%3D%27/cosmwasm.wasm.v1.MsgStoreCode%27&pagination.limit=5" 2>&1 | python3 -m json.tool 2>/dev/null | head -20
echo
curl -s "http://localhost:1317/cosmos/tx/v1beta1/txs?events=message.action%3D%27/cosmwasm.wasm.v1.MsgInstantiateContract%27&pagination.limit=5" 2>&1 | python3 -m json.tool 2>/dev/null | head -20

echo
echo "=================================================================="
echo "5. What does the LIVE frontend actually configure?"
echo "=================================================================="
echo "--- pm2 env for frontend ---"
pm2 env mstbl-frontend 2>/dev/null | grep -E '^(NEXT_PUBLIC_|CHAIN_ID|MSTBL_CONTRACT|RPC_|REST_|BECH32)' | head -20
echo
echo "--- env file used by frontend (if any) ---"
find /root -maxdepth 4 -name '.env*' -path '*frontend*' 2>/dev/null | head -5
for f in /root/frontend/.env /root/frontend/.env.production /root/frontend/.env.local; do
  if [ -f "$f" ]; then
    echo "--- $f ---"
    cat "$f" | grep -v -E '^#|^$' | head -20
  fi
done

echo
echo "=================================================================="
echo "6. What does the live site actually serve? (built _next chunks)"
echo "=================================================================="
# Find compiled chain config in built bundles
BUILT=$(find /root/frontend/.next -name '*.js' 2>/dev/null | head -1)
echo "Sample built file: $BUILT"
echo
echo "Search for chainId/contract references in built bundles:"
grep -l 'experimentalSuggestChain\|mstbl-1\|millioncoins' /root/frontend/.next/static/chunks/*.js 2>/dev/null | head -3
echo
echo "Strings found:"
grep -hoE '"chainId"[^,}]{1,30}|"coinMinimalDenom"[^,}]{1,30}|mstbl-1|millioncoins|wasm14hj2tavq' /root/frontend/.next/static/chunks/*.js 2>/dev/null | sort -u | head -20

echo
echo "=================================================================="
echo "7. Validator info — is umstbl actually used for staking?"
echo "=================================================================="
curl -s http://localhost:1317/cosmos/staking/v1beta1/validators 2>&1 | python3 -c 'import sys,json; d=json.load(sys.stdin); [print(v["operator_address"], v.get("tokens"), v.get("status")) for v in d.get("validators",[])]' 2>/dev/null

echo
echo "=================================================================="
echo "8. Live status of the public-facing app"
echo "=================================================================="
echo "https://mstbl.com/ HTML title:"
curl -s -L https://mstbl.com/ 2>/dev/null | grep -oE '<title>[^<]+</title>' | head -1
echo
echo "Frontend health:"
curl -s https://mstbl.com/api/health 2>/dev/null | head -c 200; echo

echo
echo "=================================================================="
echo "DONE"
echo "=================================================================="
