#!/usr/bin/env bash
echo "=== Bank balances at the 3 wallets (native umstbl) ==="
for a in wasm1nh5pylmsqlqfjun8qur04xhl570dknzewz0xph wasm1u07quqsn2tvu4qw3mtsyvsayqw47hk2wlqnffk wasm12mqjm7zgvmf30p53ktazn4pr7x5l765nlndzju; do
  echo "-- $a --"
  curl -s "http://localhost:1317/cosmos/bank/v1beta1/balances/$a" | python3 -m json.tool
done

echo
echo "=== CW20 contract (hardcoded in frontend) exists on chain? ==="
curl -s "http://localhost:1317/cosmwasm/wasm/v1/contract/wasm14hj2tavq8fpesdwxxcu44rty3hh90vhujrvcmstl4zr3txmfvw9s0phg4d" | head -20

echo
echo "=== Any wasm code stored on chain? ==="
curl -s "http://localhost:1317/cosmwasm/wasm/v1/code" | python3 -m json.tool 2>/dev/null | head -30

echo
echo "=== Total supply ==="
curl -s "http://localhost:1317/cosmos/bank/v1beta1/supply" | python3 -m json.tool

echo
echo "=== Staking params (bond_denom) ==="
curl -s "http://localhost:1317/cosmos/staking/v1beta1/params" | python3 -m json.tool | head -10
