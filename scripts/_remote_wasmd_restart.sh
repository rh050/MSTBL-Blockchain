#!/usr/bin/env bash
set +e
echo "--- block before ---"
curl -s https://rpc.stbl.mstbl.com/status | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])'
echo "--- restarting wasmd ---"
systemctl restart wasmd
for i in 1 2 3 4 5 6 7 8 9 10; do
  sleep 1
  STATE=$(systemctl is-active wasmd)
  BLK=$(curl -s --max-time 2 http://localhost:26657/status 2>/dev/null | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 'n/a')
  echo "t=${i}s state=$STATE block=$BLK"
done
echo
echo "--- effective protections ---"
PID=$(systemctl show -p MainPID --value wasmd)
cat /proc/$PID/status 2>/dev/null | grep -E 'NoNewPrivs|CapEff'
echo
echo "--- ProtectSystem applied? (try writing to /etc) ---"
nsenter -t $PID -m -- bash -c 'echo test > /etc/__hardening_test 2>&1; rm -f /etc/__hardening_test 2>&1' 2>&1 | head -3
