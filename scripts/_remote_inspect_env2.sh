#!/usr/bin/env bash
ENV=/root/backend/.env
echo "=== hex dump of TREASURY line + 2 lines context ==="
grep -n "TREASURY_MNEMONIC" "$ENV"
echo "---"
# Show full raw bytes for TREASURY_MNEMONIC area
awk 'BEGIN{p=0} /^TREASURY_MNEMONIC=/{p=1} p{print NR": "$0; if(/=/ && NR>1) p--}' "$ENV" | head -5
echo "---"
# Check if mnemonic spans multiple lines
sed -n '/TREASURY_MNEMONIC/,/^[A-Z][A-Z_]*=/p' "$ENV" | head -10
