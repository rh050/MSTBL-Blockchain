#!/usr/bin/env bash
# MSTBL deployment - applies all hardening to the running server.
# Idempotent. Run from the server (uploaded via scp) or via SSH stdin.
set -euo pipefail

ADMIN_TOKEN="${ADMIN_TOKEN:?ADMIN_TOKEN env required}"
SSH_ADMIN_IP="${SSH_ADMIN_IP:-}"   # optional — if set, restrict SSH to this IP
log() { echo ">> $*"; }

mkdir -p /root/_mstbl_backups
TS=$(date +%Y%m%d-%H%M%S)

# ---------------- 1. Backup current configs ----------------
log "Backing up configs to /root/_mstbl_backups/${TS}"
mkdir -p "/root/_mstbl_backups/${TS}"
cp -a /etc/caddy/Caddyfile "/root/_mstbl_backups/${TS}/Caddyfile.bak" 2>/dev/null || true
cp -a /root/backend/simple-treasury-service.js "/root/_mstbl_backups/${TS}/" 2>/dev/null || true
cp -a /root/backend/package.json "/root/_mstbl_backups/${TS}/" 2>/dev/null || true
cp -a /root/backend/.env "/root/_mstbl_backups/${TS}/env.bak" 2>/dev/null || true

# ---------------- 2. Caddy: install rate-limit plugin ----------------
if ! caddy list-modules 2>/dev/null | grep -qi 'rate_limit'; then
  log "Installing caddy-ratelimit plugin..."
  if caddy add-package github.com/mholt/caddy-ratelimit 2>&1; then
    log "rate-limit plugin installed"
  else
    log "WARN: caddy add-package failed; will deploy Caddyfile WITHOUT rate_limit blocks"
    SKIP_RATELIMIT=1
  fi
else
  log "caddy-ratelimit already present"
fi

# ---------------- 3. Deploy Caddyfile ----------------
log "Deploying hardened Caddyfile"
cp /tmp/Caddyfile.new /etc/caddy/Caddyfile

if [[ "${SKIP_RATELIMIT:-0}" == "1" ]]; then
  # Strip rate_limit blocks (between matching `rate_limit {` and closing `}`)
  python3 - <<'PY'
import re,io
p='/etc/caddy/Caddyfile'
s=open(p).read()
out=[]
depth=0
skip=False
i=0
lines=s.split('\n')
for ln in lines:
    if not skip and re.match(r'\s*rate_limit\s*\{', ln):
        skip=True; depth=1
        out.append('    # rate_limit removed (plugin not installed)')
        continue
    if skip:
        depth += ln.count('{') - ln.count('}')
        if depth<=0: skip=False
        continue
    out.append(ln)
open(p,'w').write('\n'.join(out))
PY
fi

if ! caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile; then
  log "FATAL: Caddyfile validation failed; restoring backup"
  cp "/root/_mstbl_backups/${TS}/Caddyfile.bak" /etc/caddy/Caddyfile
  exit 1
fi
systemctl reload caddy
log "Caddy reloaded"

# ---------------- 4. Backend: deploy + env + restart ----------------
log "Updating backend"
cp /tmp/backend-simple-treasury-service.js /root/backend/simple-treasury-service.js
cp /tmp/backend-package.json /root/backend/package.json

# Append/update ADMIN_API_TOKEN and ALLOWED_ORIGINS in /root/backend/.env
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
npm install --omit=dev --no-audit --no-fund --silent || npm install --no-audit --no-fund --silent
log "Restarting backend via PM2"
pm2 restart mstbl-backend --update-env
pm2 save

# ---------------- 5. Frontend: deploy modified API routes + rebuild ----------------
log "Updating frontend API routes"
mkdir -p /root/frontend/src/pages/api
cp /tmp/fe-debug-config.ts        /root/frontend/src/pages/api/debug-config.ts
cp /tmp/fe-debug-keplr-test.ts    /root/frontend/src/pages/api/debug-keplr-test.ts
cp /tmp/fe-rpc-proxy.ts           /root/frontend/src/pages/api/rpc-proxy.ts
cp /tmp/fe-debug.tsx              /root/frontend/src/pages/debug.tsx
cp /tmp/fe-next.config.mjs        /root/frontend/next.config.mjs

cd /root/frontend
log "Building frontend (this may take ~2-3 minutes)"
NODE_OPTIONS="--max-old-space-size=2048" npm run build 2>&1 | tail -30
log "Restarting frontend via PM2"
pm2 restart mstbl-frontend --update-env
pm2 save

# ---------------- 6. UFW firewall ----------------
log "Configuring UFW"
if ! command -v ufw >/dev/null; then apt-get update -y && apt-get install -y ufw; fi

# Set defaults BEFORE enabling so SSH stays alive
ufw --force reset >/dev/null
ufw default deny incoming
ufw default allow outgoing
if [[ -n "$SSH_ADMIN_IP" ]]; then
  ufw allow from "$SSH_ADMIN_IP" to any port 22 proto tcp comment 'admin SSH'
fi
# Always also allow rate-limited SSH from anywhere as fallback (avoid lockout)
ufw limit 22/tcp comment 'ssh rate-limited'
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 26656/tcp comment 'tendermint p2p'
# Explicit deny (defense in depth) for ports that were previously exposed
ufw deny 3000/tcp
ufw deny 3002/tcp
ufw deny 26657/tcp
ufw --force enable
ufw status verbose

# ---------------- 7. fail2ban ----------------
log "Configuring fail2ban"
apt-get install -y fail2ban >/dev/null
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
systemctl enable fail2ban >/dev/null
systemctl restart fail2ban

# ---------------- 8. unattended-upgrades: explicit policy ----------------
log "Pinning unattended-upgrades policy (no surprise reboots during day)"
cat >/etc/apt/apt.conf.d/52unattended-upgrades-mstbl <<'EOF'
// MSTBL: explicit overrides for unattended-upgrades.
// Reboot only at 04:00 UTC if a kernel update requires it,
// instead of unpredictable mid-day reboots.
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-WithUsers "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:00";
EOF

# ---------------- 9. wasmd unit hardening ----------------
log "Hardening wasmd systemd unit"
if [[ -f /etc/systemd/system/wasmd.service ]]; then
  if ! grep -q 'NoNewPrivileges' /etc/systemd/system/wasmd.service; then
    sed -i '/^\[Service\]/a NoNewPrivileges=true\nProtectSystem=full\nProtectHome=read-only\nReadWritePaths=/root/.wasmd\nPrivateTmp=true' /etc/systemd/system/wasmd.service
    systemctl daemon-reload
    log "wasmd unit hardened (will apply on next restart)"
  else
    log "wasmd unit already hardened"
  fi
fi

# ---------------- 10. Verification ----------------
log "Verifying..."
echo
echo "--- caddy reload ---"
systemctl is-active caddy
echo "--- pm2 ---"
pm2 list
echo "--- ufw ---"
ufw status numbered | head -25
echo
echo "--- public probes ---"
curl -fsS -o /dev/null -w 'mstbl.com           %{http_code}\n' https://mstbl.com/ || true
curl -fsS -o /dev/null -w 'rpc /status         %{http_code}\n' https://rpc.stbl.mstbl.com/status || true
echo -n "rpc /dump_consensus_state (expect 403): "
curl -s -o /dev/null -w '%{http_code}\n' https://rpc.stbl.mstbl.com/dump_consensus_state
echo -n "mstbl.com /api/debug-config (expect 404): "
curl -s -o /dev/null -w '%{http_code}\n' https://mstbl.com/api/debug-config
echo -n "api /swagger/ (expect 403): "
curl -s -o /dev/null -w '%{http_code}\n' https://api.stbl.mstbl.com/swagger/
echo -n "treasury /api/treasury/health (expect 200): "
curl -s -o /dev/null -w '%{http_code}\n' https://api.stbl.mstbl.com/api/treasury/health || true

log "Done."
