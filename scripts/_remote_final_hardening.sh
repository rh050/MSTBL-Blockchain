#!/usr/bin/env bash
# Final hardening: deploy backend route aliases + disable SSH password auth.
# SSH password disable is reversible (config file edit, restart sshd).
set -e

# 1. Deploy backend route aliases
cp /tmp/backend-simple-treasury-service.js /root/backend/simple-treasury-service.js
pm2 restart mstbl-backend --update-env >/dev/null
sleep 2
echo "=== route alias verification ==="
curl -s -o /dev/null -w 'POST /api/purchase/process-purchase (no token, expect 401): %{http_code}\n' \
  -X POST https://api.stbl.mstbl.com/api/purchase/process-purchase \
  -H 'content-type: application/json' -d '{}'
curl -s -o /dev/null -w 'POST /api/purchase/check-usdc-balance         (expect 200/400): %{http_code}\n' \
  -X POST https://api.stbl.mstbl.com/api/purchase/check-usdc-balance \
  -H 'content-type: application/json' -d '{"address":"wasm1xxx","requiredAmount":"1"}'

echo
echo "=== Disabling SSH password auth ==="
# Pre-flight: confirm authorized_keys exists and has at least one key
test -s /root/.ssh/authorized_keys || { echo "REFUSED: no authorized_keys"; exit 1; }
echo "  authorized_keys lines: $(wc -l < /root/.ssh/authorized_keys)"

# Backup
cp -a /etc/ssh/sshd_config /etc/ssh/sshd_config.bak.$(date +%s)

# Drop-in (preferred over editing sshd_config directly)
mkdir -p /etc/ssh/sshd_config.d
cat >/etc/ssh/sshd_config.d/99-mstbl-hardening.conf <<'EOF'
PasswordAuthentication no
PermitRootLogin prohibit-password
PubkeyAuthentication yes
KbdInteractiveAuthentication no
ChallengeResponseAuthentication no
UsePAM yes
MaxAuthTries 3
LoginGraceTime 20
EOF

# Validate before restart
if sshd -t; then
  systemctl restart ssh
  sleep 1
  echo "  sshd restarted"
  sshd -T 2>/dev/null | grep -iE 'passwordauth|permitroot|maxauth' | head -5
else
  echo "  sshd config invalid — leaving old config in place"
  rm /etc/ssh/sshd_config.d/99-mstbl-hardening.conf
  exit 1
fi

echo
echo "=== fail2ban status ==="
fail2ban-client status sshd | grep -E 'Currently banned|Total banned'
