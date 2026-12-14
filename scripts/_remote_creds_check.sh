#!/usr/bin/env bash
set +e
echo "=== systemd version ==="
systemctl --version | head -1
echo
echo "=== systemd-creds ==="
which systemd-creds && systemd-creds --version 2>/dev/null | head -2
echo
echo "=== TPM (better encryption) ==="
ls /dev/tpm* 2>/dev/null || echo "no TPM (will fall back to host key only - still better than plaintext)"
echo
echo "=== /etc/credstore.encrypted ==="
ls -la /etc/credstore.encrypted 2>/dev/null || echo "(does not exist yet)"
echo
echo "=== test encrypt ==="
echo "test-secret" | systemd-creds encrypt --name=test - - 2>&1 | head -3
echo
echo "=== validator state ==="
curl -s https://rpc.stbl.mstbl.com/status | python3 -c "
import sys,json
d=json.load(sys.stdin)['result']
print('voting_power:', d['validator_info']['voting_power'])
print('latest_block:', d['sync_info']['latest_block_height'])
print('catching_up:', d['sync_info']['catching_up'])
"
echo
echo "=== wasmd unit (for editing strategy) ==="
grep -E '^(EnvironmentFile|Environment|ExecStart|User|LoadCredentialEncrypted)' /etc/systemd/system/wasmd.service | head -10
echo
echo "=== validator missed-blocks (from current run) ==="
journalctl -u wasmd --since "1 hour ago" 2>/dev/null | grep -iE 'missed|signed' | tail -3
