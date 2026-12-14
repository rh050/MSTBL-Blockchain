#!/usr/bin/env bash
echo "=== 1. .env contains zero mnemonics? ==="
grep -c MNEMONIC /root/backend/.env || echo "  0 (clean)"
echo
echo "=== 2. Encrypted credentials on disk ==="
ls -la /etc/credstore.encrypted/
echo
echo "=== 3. Plaintext mnemonics anywhere on disk? (excluding backups dir) ==="
# Search for any 24-word lowercase string lookalikes in /root, excluding backups
grep -rIE 'MNEMONIC=[a-z]+ [a-z]+' /root --exclude-dir=_mstbl_backups --exclude-dir=node_modules --exclude-dir=.next 2>/dev/null | head -5 || echo "  (none in active code)"
echo
echo "=== 4. PM2 environment leak test (mnemonics should NOT show in pm2 env output) ==="
pm2 env mstbl-backend 2>/dev/null | grep -iE 'MNEMONIC' | head -3 || echo "  (not in pm2 logs/env table — OK)"
echo
echo "=== 5. Process can still query treasury balance (proves mnemonic decrypted correctly) ==="
curl -s http://localhost:3002/health | python3 -c 'import sys,json;d=json.load(sys.stdin);print("  status:",d["status"]);print("  treasury:",d["addresses"]["treasury"]);print("  sale:    ",d["addresses"]["sale"])'
echo
echo "=== 6. Public-facing endpoints all green ==="
for u in mstbl.com app.stbl.mstbl.com rpc.stbl.mstbl.com api.stbl.mstbl.com; do
  if [ "$u" = "rpc.stbl.mstbl.com" ]; then path=/status; elif [ "$u" = "api.stbl.mstbl.com" ]; then path=/api/treasury/health; else path=/; fi
  printf "  https://%s%-22s %s\n" "$u" "$path" "$(curl -s -o /dev/null -w '%{http_code}' "https://$u$path")"
done
echo
echo "=== 7. Wasmd hardening still applied + chain progressing ==="
PID=$(systemctl show -p MainPID --value wasmd)
grep -E 'NoNewPrivs' /proc/$PID/status
curl -s https://rpc.stbl.mstbl.com/status | python3 -c 'import sys,json;d=json.load(sys.stdin)["result"];print("  block:",d["sync_info"]["latest_block_height"]);print("  catching_up:",d["sync_info"]["catching_up"]);print("  voting_power:",d["validator_info"]["voting_power"])'
echo
echo "=== 8. Recent errors? ==="
pm2 logs mstbl-backend --nostream --lines 10 --err 2>&1 | tail -10
echo
echo "=== 9. SSH lockdown ==="
sshd -T 2>/dev/null | grep -iE '^passwordauth|^permitroot|^maxauth'
echo
echo "=== 10. fail2ban currently banning ==="
fail2ban-client status sshd | grep 'Currently banned'
echo
echo "=== 11. Disk + memory ==="
free -h | head -2
df -h / | tail -1
