#!/usr/bin/env bash
ENV=/root/backend/.env
echo "=== full TREASURY line ==="
grep "^TREASURY_MNEMONIC=" "$ENV" | head -1 | awk '{print "length:", length($0); print "value:", $0}'
echo
echo "=== word counts after stripping quotes ==="
for k in SALE_WALLET_MNEMONIC TREASURY_MNEMONIC VALIDATOR_MNEMONIC; do
  v=$(grep "^$k=" "$ENV" | head -1 | sed -E "s/^$k=//; s/^['\"]//; s/['\"]$//")
  wc=$(echo -n "$v" | wc -w)
  first2=$(echo "$v" | awk '{print $1, $2}')
  last2=$(echo "$v" | awk '{print $(NF-1), $NF}')
  echo "  $k: $wc words   first2='$first2'   last2='$last2'"
done
echo
echo "=== count of MNEMONIC lines ==="
grep -c MNEMONIC "$ENV"
