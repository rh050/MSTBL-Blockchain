#!/usr/bin/env bash
set -e
echo "=== chain_id from RPC ==="
curl -s https://rpc.stbl.mstbl.com/status | grep -oE '"network":"[^"]+"' || true
echo
echo "=== genesis chain_id ==="
grep -m1 chain_id /root/.wasmd/config/genesis.json 2>/dev/null
echo
echo "=== genesis bond_denom ==="
grep -m1 bond_denom /root/.wasmd/config/genesis.json 2>/dev/null
echo
echo "=== .env perms ==="
ls -la /root/backend/.env
echo
echo "=== .env keys ==="
awk -F= '/^[A-Z]/{print $1}' /root/backend/.env
echo
echo "=== git in /root/backend /root/frontend ==="
for d in /root/backend /root/frontend; do
  echo "--- $d ---"
  if [ -d "$d/.git" ]; then
    cd "$d" && git log --oneline -3 2>&1 && git remote -v 2>&1
  else
    echo "no git"
  fi
done
echo
echo "=== leaked-secret scan in /root/frontend public files ==="
grep -rE "(MNEMONIC|PRIVATE_KEY|api[_-]?key)" /root/frontend/public 2>/dev/null | head -5 || echo "clean"
grep -rE "(MNEMONIC|PRIVATE_KEY)" /root/frontend/.next 2>/dev/null | head -5 || true
