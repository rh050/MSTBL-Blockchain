#!/usr/bin/env bash
# Resume deployment after Caddy was fixed manually.
set -euo pipefail
ADMIN_TOKEN="${ADMIN_TOKEN:?ADMIN_TOKEN required}"
SSH_ADMIN_IP="${SSH_ADMIN_IP:-}"
log() { echo ">> $*"; }

# ---- Backend ----
log "Updating backend code"
cp /tmp/backend-simple-treasury-service.js /root/backend/simple-treasury-service.js
cp /tmp/backend-package.json /root/backend/package.json

ENV_FILE=/root/backend/.env
touch "$ENV_FILE"
sed -i '/^ADMIN_API_TOKEN=/d;/^ALLOWED_ORIGINS=/d;/^RATE_LIMIT_MAX=/d;/^RATE_LIMIT_WINDOW_MS=/d' "$ENV_FILE"
{
  echo "ADMIN_API_TOKEN=${ADMIN_TOKEN}"
  echo "ALLOWED_ORIGINS=https://mstbl.com,https://app.stbl.mstbl.com"
  echo "RATE_LIMIT_MAX=60"
  echo "RATE_LIMIT_WINDOW_MS=60000"
} >> "$ENV_FILE"
chmod 600 "$ENV_FILE"

cd /root/backend
log "npm install (helmet + express-rate-limit)"
npm install --omit=dev --no-audit --no-fund --silent 2>&1 | tail -5 || npm install --no-audit --no-fund --silent 2>&1 | tail -5
log "Restarting mstbl-backend"
pm2 restart mstbl-backend --update-env >/dev/null
sleep 2
curl -fsS http://localhost:3002/health | head -c 200; echo

# ---- Frontend ----
log "Updating frontend API routes + config"
cp /tmp/fe-debug-config.ts        /root/frontend/src/pages/api/debug-config.ts
cp /tmp/fe-debug-keplr-test.ts    /root/frontend/src/pages/api/debug-keplr-test.ts
cp /tmp/fe-rpc-proxy.ts           /root/frontend/src/pages/api/rpc-proxy.ts
cp /tmp/fe-debug.tsx              /root/frontend/src/pages/debug.tsx
cp /tmp/fe-next.config.mjs        /root/frontend/next.config.mjs

cd /root/frontend
log "Building frontend (this may take 1-3 minutes)..."
NODE_OPTIONS="--max-old-space-size=2560" npm run build 2>&1 | tail -10

log "Restarting mstbl-frontend"
pm2 restart mstbl-frontend --update-env >/dev/null
pm2 save >/dev/null
sleep 3

# ---- UFW ----
log "Configuring UFW"
if ! command -v ufw >/dev/null; then apt-get update -y >/dev/null && apt-get install -y ufw >/dev/null; fi

# CRITICAL: build rules BEFORE enable, never reset over an active SSH session blindly.
ufw --force reset >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
if [[ -n "$SSH_ADMIN_IP" ]]; then
  ufw allow from "$SSH_ADMIN_IP" to any port 22 proto tcp comment 'admin SSH' >/dev/null
fi
ufw limit 22/tcp comment 'ssh fallback rate-limited' >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw allow 26656/tcp comment 'tendermint p2p' >/dev/null
ufw deny 3000/tcp >/dev/null
ufw deny 3002/tcp >/dev/null
ufw deny 26657/tcp >/dev/null
ufw --force enable >/dev/null
ufw status verbose | head -25

# ---- fail2ban ----
log "Configuring fail2ban"
DEBIAN_FRONTEND=noninteractive apt-get install -y fail2ban >/dev/null
mkdir -p /etc/fail2ban/jail.d /etc/fail2ban/filter.d
cat >/etc/fail2ban/jail.d/mstbl.conf <<'EOF'
[sshd]
enabled  = true
port     = ssh
maxretry = 5
bantime  = 1h
findtime = 10m

[caddy-abuse]
enabled  = true
filter   = caddy-abuse
port     = http,https
logpath  = /var/log/caddy/access.log
maxretry = 80
findtime = 1m
bantime  = 1h
EOF
cat >/etc/fail2ban/filter.d/caddy-abuse.conf <<'EOF'
[Definition]
failregex = ^.*"remote_ip":"<HOST>".*"status":(?:401|403|429|444).*$
ignoreregex =
EOF
systemctl enable fail2ban >/dev/null 2>&1 || true
systemctl restart fail2ban
sleep 1
fail2ban-client status 2>/dev/null | head -5

# ---- unattended-upgrades policy ----
log "Pinning unattended-upgrades reboot to 04:00"
cat >/etc/apt/apt.conf.d/52unattended-upgrades-mstbl <<'EOF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-WithUsers "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:00";
EOF

# ---- wasmd unit hardening ----
log "Hardening wasmd unit"
if [[ -f /etc/systemd/system/wasmd.service ]] && ! grep -q 'NoNewPrivileges' /etc/systemd/system/wasmd.service; then
  sed -i '/^\[Service\]/a NoNewPrivileges=true\nProtectSystem=full\nProtectHome=read-only\nReadWritePaths=/root/.wasmd\nPrivateTmp=true' /etc/systemd/system/wasmd.service
  systemctl daemon-reload
  log "wasmd unit hardened (will apply on next restart)"
fi

# ---- Verification ----
echo
log "=========== VERIFICATION ==========="
echo "caddy:    $(systemctl is-active caddy)"
echo "wasmd:    $(systemctl is-active wasmd)"
echo "fail2ban: $(systemctl is-active fail2ban)"
pm2 list --no-color 2>&1 | tail -8
echo
echo "--- public probes ---"
printf 'mstbl.com /                              %s\n'  "$(curl -s -o /dev/null -w '%{http_code}' https://mstbl.com/)"
printf 'rpc /status (expect 200)                 %s\n'  "$(curl -s -o /dev/null -w '%{http_code}' https://rpc.stbl.mstbl.com/status)"
printf 'rpc /dump_consensus_state (expect 403)   %s\n'  "$(curl -s -o /dev/null -w '%{http_code}' https://rpc.stbl.mstbl.com/dump_consensus_state)"
printf 'rpc /genesis_chunked (expect 403)        %s\n'  "$(curl -s -o /dev/null -w '%{http_code}' 'https://rpc.stbl.mstbl.com/genesis_chunked?chunk=0')"
printf 'mstbl.com /api/debug-config (expect 404) %s\n'  "$(curl -s -o /dev/null -w '%{http_code}' https://mstbl.com/api/debug-config)"
printf 'mstbl.com /api/debug-keplr-test (404)    %s\n'  "$(curl -s -o /dev/null -w '%{http_code}' https://mstbl.com/api/debug-keplr-test)"
printf 'mstbl.com /debug (404)                   %s\n'  "$(curl -s -o /dev/null -w '%{http_code}' https://mstbl.com/debug)"
printf 'api /swagger/ (expect 403)               %s\n'  "$(curl -s -o /dev/null -w '%{http_code}' https://api.stbl.mstbl.com/swagger/)"
printf 'api /api/treasury/health (expect 200)    %s\n'  "$(curl -s -o /dev/null -w '%{http_code}' https://api.stbl.mstbl.com/api/treasury/health)"
echo
echo "--- security headers on mstbl.com ---"
curl -sI https://mstbl.com/ | grep -iE 'strict-transport|x-frame|x-content|referrer|permissions|server|x-powered'
log "DONE"
