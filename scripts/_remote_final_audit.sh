#!/usr/bin/env bash
# Final security audit — read-only, no service restarts.
set +e

echo "=== 1. wasmd unit hardening (will activate on next reboot) ==="
grep -E 'NoNewPrivileges|ProtectSystem|ProtectHome|ReadWritePaths|PrivateTmp' /etc/systemd/system/wasmd.service 2>/dev/null

echo
echo "=== 2. wasmd current process effective protections ==="
WPID=$(systemctl show -p MainPID --value wasmd 2>/dev/null)
echo "  MainPID=$WPID"
if [ -n "$WPID" ] && [ "$WPID" != "0" ]; then
  cat /proc/$WPID/status 2>/dev/null | grep -E 'NoNewPrivs|CapEff|CapBnd' | head -5
fi

echo
echo "=== 3. Backend admin token in use ==="
curl -s -o /dev/null -w "no-token: %{http_code}\n" -X POST https://api.stbl.mstbl.com/api/purchase/process-purchase -H 'content-type: application/json' -d '{}'
curl -s -o /dev/null -w "wrong-token: %{http_code}\n" -X POST https://api.stbl.mstbl.com/api/purchase/process-purchase -H 'content-type: application/json' -H 'x-admin-token: wrong' -d '{}'

echo
echo "=== 4. Backend rate limit (15 fast hits to /api/treasury/health) ==="
for i in $(seq 1 15); do
  curl -s -o /dev/null -w '%{http_code} ' https://api.stbl.mstbl.com/api/treasury/health
done; echo

echo
echo "=== 5. CORS allow-list test ==="
echo "  evil origin (expect no allow-origin):"
curl -s -I -H 'Origin: https://evil.example' https://api.stbl.mstbl.com/api/treasury/health | grep -i access-control-allow-origin || echo "  (no header — good)"
echo "  good origin:"
curl -s -I -H 'Origin: https://mstbl.com' https://api.stbl.mstbl.com/api/treasury/health | grep -i access-control-allow-origin

echo
echo "=== 6. fail2ban jails ==="
fail2ban-client status sshd 2>/dev/null | grep -E 'Currently|Total'
fail2ban-client status caddy-abuse 2>/dev/null | grep -E 'Currently|Total'

echo
echo "=== 7. UFW summary ==="
ufw status numbered 2>/dev/null | head -25

echo
echo "=== 8. Open ports externally (bind addresses) ==="
ss -tlnp 2>/dev/null | awk 'NR==1 || /LISTEN/' | head -20

echo
echo "=== 9. Recent failed logins (24h) ==="
journalctl -u ssh -u sshd --since "24 hours ago" 2>/dev/null | grep -iE 'failed|invalid' | tail -5
echo "  (count): $(journalctl -u ssh -u sshd --since '24 hours ago' 2>/dev/null | grep -ciE 'failed|invalid')"

echo
echo "=== 10. unattended-upgrades policy ==="
cat /etc/apt/apt.conf.d/52unattended-upgrades-mstbl 2>/dev/null

echo
echo "=== 11. Disk + memory ==="
df -h / | tail -1
free -h | head -2

echo
echo "=== 12. wasmd peers (point of failure check) ==="
curl -s https://rpc.stbl.mstbl.com/net_info | python3 -c "import sys,json;d=json.load(sys.stdin);print('  n_peers:',d['result']['n_peers'])" 2>/dev/null

echo
echo "=== 13. Latest block + sync status ==="
curl -s https://rpc.stbl.mstbl.com/status | python3 -c "
import sys,json
d=json.load(sys.stdin)['result']
si=d['sync_info']
print('  latest_block_height:', si['latest_block_height'])
print('  catching_up:', si['catching_up'])
print('  network:', d['node_info']['network'])
" 2>/dev/null
