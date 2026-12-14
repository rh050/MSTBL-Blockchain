#!/usr/bin/env bash
# MSTBL Server Hardening Script
# Run as root on the validator/web host.
# 2026-05-05
set -euo pipefail

log() { echo ">> $*"; }

# ---------- 1. UFW firewall ----------
# Goal: only expose 22 (SSH), 80 (HTTP→HTTPS), 443 (HTTPS), and 26656 (P2P).
# Block 26657 / 1317 / 9090 / 3000 / 3002 from the public internet so they
# cannot be used to bypass Caddy (rate-limit, auth, blocked paths).
log "Configuring UFW..."
if ! command -v ufw >/dev/null 2>&1; then
  apt-get update -y && apt-get install -y ufw
fi

ufw --force reset
ufw default deny incoming
ufw default allow outgoing

# Restrict SSH to a specific admin IP if SSH_ADMIN_IP is provided.
if [[ -n "${SSH_ADMIN_IP:-}" ]]; then
  log "Allowing SSH only from ${SSH_ADMIN_IP}"
  ufw allow from "${SSH_ADMIN_IP}" to any port 22 proto tcp
else
  log "WARNING: SSH_ADMIN_IP not set - allowing 22/tcp from anywhere (restrict ASAP)"
  ufw limit 22/tcp
fi

ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 26656/tcp comment 'tendermint p2p'

# Explicit deny for previously-exposed ports (defense-in-depth).
ufw deny 1317/tcp
ufw deny 3000/tcp
ufw deny 3002/tcp
ufw deny 9090/tcp
ufw deny 26657/tcp
ufw deny 26660/tcp

ufw --force enable
ufw status verbose

# ---------- 2. fail2ban (protect SSH and Caddy) ----------
log "Installing fail2ban..."
apt-get install -y fail2ban
cat >/etc/fail2ban/jail.d/mstbl.conf <<'EOF'
[sshd]
enabled  = true
port     = ssh
maxretry = 5
bantime  = 1h
findtime = 10m

[caddy-status]
enabled  = true
filter   = caddy-status
port     = http,https
logpath  = /var/log/caddy/access.log
maxretry = 60
findtime = 1m
bantime  = 1h
EOF

cat >/etc/fail2ban/filter.d/caddy-status.conf <<'EOF'
[Definition]
failregex = ^.*"remote_ip":"<HOST>".*"status":(?:401|403|429|444).*$
ignoreregex =
EOF
systemctl restart fail2ban
systemctl enable fail2ban

# ---------- 3. systemd unit for stbld with auto-restart ----------
log "Configuring stbld systemd unit..."
STBLD_USER="${STBLD_USER:-stbld}"
STBLD_HOME="${STBLD_HOME:-/home/${STBLD_USER}/.stbld}"
STBLD_BIN="${STBLD_BIN:-/usr/local/bin/stbld}"

if id "${STBLD_USER}" >/dev/null 2>&1; then
  cat >/etc/systemd/system/stbld.service <<EOF
[Unit]
Description=MSTBL stbld validator
After=network-online.target
Wants=network-online.target

[Service]
User=${STBLD_USER}
ExecStart=${STBLD_BIN} start --home ${STBLD_HOME}
Restart=always
RestartSec=5s
LimitNOFILE=65535
# Hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=read-only
ReadWritePaths=${STBLD_HOME}

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable stbld
  log "stbld.service installed (start manually after verifying config: systemctl restart stbld)"
else
  log "User ${STBLD_USER} not found - skipping stbld systemd unit"
fi

# ---------- 4. Reload Caddy with hardened config ----------
if command -v caddy >/dev/null 2>&1; then
  log "Validating Caddyfile..."
  caddy validate --config /etc/caddy/Caddyfile || {
    log "Caddyfile validation FAILED - not reloading."
    exit 1
  }
  log "Reloading Caddy..."
  systemctl reload caddy || systemctl restart caddy
fi

# ---------- 5. Unattended security updates ----------
log "Enabling unattended-upgrades..."
apt-get install -y unattended-upgrades
dpkg-reconfigure -f noninteractive unattended-upgrades

log "Done. Verify:"
log "  ufw status verbose"
log "  systemctl status stbld caddy fail2ban"
log "  curl -I https://rpc.stbl.mstbl.com/dump_consensus_state   # should be 403"
log "  curl -I https://mstbl.com/api/debug-config                # should be 404"
