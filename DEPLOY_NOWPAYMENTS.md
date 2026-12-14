# MSTBL Purchase System — NOWPayments Deployment Runbook

This runbook deploys the new NOWPayments-based purchase flow + admin
dashboard. Run all commands as **root** on the Hetzner host
(`91.98.80.185`) unless stated otherwise.

---

## 0. Prerequisites

You must already have:

- `wasmd` running with chain `millioncoins`
- The existing backend service file (PM2 or systemd, doesn't matter)
- A fresh **NOWPayments API key** and **IPN secret** (rotate the ones
  that were pasted in chat — they are considered compromised)
- A strong initial admin password (mix of 20+ random chars)
- DNS A-record for `admin.stbl.mstbl.com` pointing to the server

---

## 1. Pull the code

```bash
cd /root/MSTBL
git pull        # or your usual sync method
```

Confirm new files exist:

```bash
ls backend/lib/        # db.js admin-auth.js chain.js nowpayments.js pricing.js
ls backend/routes/     # admin.js ipn.js purchase.js
ls frontend/src/pages/admin/   # login.tsx setup-2fa.tsx index.tsx
```

---

## 2. Install new backend deps

```bash
cd /root/MSTBL/backend
npm install
```

This pulls `better-sqlite3`, `bcryptjs`, `otplib`, `qrcode`.

---

## 3. Encrypt the three new secrets with systemd-creds

```bash
# 3a. NOWPayments API key
printf '%s' 'YOUR_NEW_NOWPAYMENTS_API_KEY' | \
  systemd-creds encrypt --name=NOWPAYMENTS_API_KEY - \
    /etc/credstore.encrypted/NOWPAYMENTS_API_KEY

# 3b. NOWPayments IPN secret
printf '%s' 'YOUR_NEW_NOWPAYMENTS_IPN_SECRET' | \
  systemd-creds encrypt --name=NOWPAYMENTS_IPN_SECRET - \
    /etc/credstore.encrypted/NOWPAYMENTS_IPN_SECRET

# 3c. Initial admin password (only used the very first time the service starts)
printf '%s' 'a-long-random-password-here' | \
  systemd-creds encrypt --name=ADMIN_BOOTSTRAP_PASSWORD - \
    /etc/credstore.encrypted/ADMIN_BOOTSTRAP_PASSWORD

# 3d. (optional) session signing secret — random 32 bytes
openssl rand -hex 32 | \
  systemd-creds encrypt --name=ADMIN_SESSION_SECRET - \
    /etc/credstore.encrypted/ADMIN_SESSION_SECRET

# Verify perms
chmod 600 /etc/credstore.encrypted/NOWPAYMENTS_* /etc/credstore.encrypted/ADMIN_*
ls -la /etc/credstore.encrypted/
```

Do **NOT** echo the plaintext into shell history. Either type the
secrets into a heredoc or pipe from a file you immediately `shred`.

---

## 4. Set the remaining env vars in `/root/MSTBL/backend/.env`

Add (or update) these keys — they are non-secret and can stay in `.env`:

```ini
# Chain / wallet
CHAIN_RPC=http://localhost:26657
CHAIN_ID=millioncoins
DENOM=umstbl
BECH32_PREFIX=wasm
SALE_ADDRESS=wasm1u07quqsn2tvu4qw3mtsyvsayqw47hk2wlqnffk

# Pricing (defaults shown — only override if stage changes)
MSTBL_CURRENT_STAGE=1

# NOWPayments
PURCHASE_IPN_URL=https://api.stbl.mstbl.com/api/purchase/ipn
PURCHASE_NETWORKS=usdcerc20,usdctrc20,usdcsol,usdcbsc,usdcmatic
AUTO_APPROVE_USD_MAX=1001

# CORS
ALLOWED_ORIGINS=https://mstbl.com,https://app.stbl.mstbl.com,https://admin.stbl.mstbl.com
```

The mnemonics + NOWPayments + admin secrets are injected by
`start-with-creds.sh`, not by `.env`.

---

## 5. Restart backend

```bash
# If using PM2:
pm2 restart mstbl-backend
pm2 logs mstbl-backend --lines 50

# Verify endpoints
curl -s https://api.stbl.mstbl.com/api/purchase/networks | jq
curl -s https://api.stbl.mstbl.com/api/purchase/price    | jq
curl -s -X POST https://api.stbl.mstbl.com/api/admin/login \
   -H 'Content-Type: application/json' \
   -d '{"username":"admin","password":"WRONG"}' | jq
# Expect: {"error":"Invalid credentials"}
```

In the logs you should see (once, on first boot):

```
[admin-auth] Bootstrapped initial admin user 'admin'
```

If you do NOT see that, the `ADMIN_BOOTSTRAP_PASSWORD` credential isn't
being decrypted; check `systemctl cat` for your service and confirm
`start-with-creds.sh` is the ExecStart.

---

## 6. Update Caddy

```bash
cp /root/MSTBL/Caddyfile /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
```

Confirm the admin subdomain serves and TLS is issued:

```bash
curl -I https://admin.stbl.mstbl.com/admin/login
# Expect: 200 OK with HTTPS
```

---

## 7. Build & deploy frontend

```bash
cd /root/MSTBL/frontend
npm install         # picks up no new deps but ensures lockfile is current
npm run build
pm2 restart mstbl-frontend
```

Browse to:

- https://mstbl.com — the public site should now show the new buy flow
- https://admin.stbl.mstbl.com/admin/login — admin sign-in

---

## 8. Configure NOWPayments dashboard

In your NOWPayments account:

1. **API Keys** → confirm the key you just encrypted is active.
2. **Store Settings** → **IPN Callback URL**:
   `https://api.stbl.mstbl.com/api/purchase/ipn`
3. **Store Settings** → **IPN Secret**: must match what you encrypted in 3b.
4. **Allowed currencies**: enable at minimum
   `USDCERC20`, `USDCTRC20`, `USDCSOL`, `USDCBSC`, `USDCMATIC`.
5. Save.

---

## 9. First admin login + 2FA enrollment

1. Browse to `https://admin.stbl.mstbl.com/admin/login`
2. Username: `admin`
3. Password: the `ADMIN_BOOTSTRAP_PASSWORD` you encrypted in 3c
4. You'll be redirected to `/admin/setup-2fa`
5. Scan the QR with Google Authenticator / Authy / 1Password
6. Enter the 6-digit code to confirm — 2FA is now required.

**Immediately after**: change the password by directly editing the
admin_users table (or wait for a future password-change endpoint).
For now, leave the bootstrap password as it is, but treat it as the
canonical password and store it in your password manager.

To remove the bootstrap credential so it doesn't drift:

```bash
# Optional: rotate the password out of credstore so a future restart
# doesn't try to reinsert it. (bootstrap() is a no-op once a user exists.)
shred -u /etc/credstore.encrypted/ADMIN_BOOTSTRAP_PASSWORD
```

---

## 10. Smoke test the full purchase loop

In a private window (not signed in to admin):

1. Go to https://mstbl.com → connect Keplr → enter `$1` → pick USDC SOL
   (cheapest fees).
2. The site should show a NOWPayments deposit address + the exact
   amount.
3. Send the funds. Wait ~1 minute.
4. Status should change `waiting → confirming → finished`, then
   `delivery_status: sent`, with a tx hash.
5. Check the buyer's Keplr — they should have ~1 MSTBL.

If amount was over $1,001:

- Status will park at `manual_pending`.
- Log into admin dashboard → approve with 2FA code → tx hash appears.

---

## 11. Rollback

If anything breaks:

```bash
# Backend:
git -C /root/MSTBL checkout <previous-commit> -- backend/
pm2 restart mstbl-backend

# Frontend:
git -C /root/MSTBL checkout <previous-commit> -- frontend/
cd /root/MSTBL/frontend && npm run build && pm2 restart mstbl-frontend

# Caddy:
git -C /root/MSTBL checkout <previous-commit> -- Caddyfile
cp /root/MSTBL/Caddyfile /etc/caddy/Caddyfile
systemctl reload caddy
```

The SQLite DB at `/root/MSTBL/backend/data/mstbl.db` is safe to keep —
it doesn't affect the legacy code path.

---

## Files added in this change

- `backend/lib/db.js`
- `backend/lib/nowpayments.js`
- `backend/lib/chain.js`
- `backend/lib/admin-auth.js`
- `backend/lib/pricing.js`
- `backend/routes/purchase.js`
- `backend/routes/ipn.js`
- `backend/routes/admin.js`
- `frontend/src/lib/adminApi.ts`
- `frontend/src/pages/admin/login.tsx`
- `frontend/src/pages/admin/setup-2fa.tsx`
- `frontend/src/pages/admin/index.tsx`
- `frontend/src/components/BuyMstblFlow.tsx`

## Files modified

- `backend/simple-treasury-service.js` — wires new routers
- `backend/package.json` — new dependencies
- `backend/start-with-creds.sh` — decrypts new credentials
- `frontend/src/pages/index.tsx` — swaps `PurchaseFlow` → `BuyMstblFlow`
- `Caddyfile` — admin subdomain + admin API path
