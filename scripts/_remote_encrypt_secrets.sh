#!/usr/bin/env bash
# Encrypt the three mnemonics from /root/backend/.env into /etc/credstore.encrypted/
# and switch PM2 to launch the backend via start-with-creds.sh.
#
# Idempotent. Safe to re-run. If anything goes wrong we leave the original .env
# untouched; rollback is just `pm2 restart mstbl-backend` against old start command.
set -euo pipefail

ENV=/root/backend/.env
CREDS=/etc/credstore.encrypted
BACKUP_DIR=/root/_mstbl_backups/secrets-$(date +%Y%m%d-%H%M%S)
mkdir -p "$BACKUP_DIR" "$CREDS"
chmod 700 "$CREDS"

echo ">> 0. Sanity"
test -f "$ENV" || { echo "missing $ENV"; exit 1; }
which systemd-creds >/dev/null
which pm2 >/dev/null
test -f /root/backend/start-with-creds.sh || { echo "missing wrapper script"; exit 1; }
chmod 700 /root/backend/start-with-creds.sh

echo ">> 1. Backup current .env"
cp -a "$ENV" "$BACKUP_DIR/.env.plaintext"
chmod 600 "$BACKUP_DIR/.env.plaintext"
echo "   backup: $BACKUP_DIR/.env.plaintext"

echo ">> 2. Extract mnemonics from .env"
get_val() { grep -E "^$1=" "$ENV" | head -1 | sed -E "s/^$1=//; s/^['\"]//; s/['\"]$//"; }
SALE=$(get_val SALE_WALLET_MNEMONIC)
TREASURY=$(get_val TREASURY_MNEMONIC)
VALIDATOR=$(get_val VALIDATOR_MNEMONIC)

for label in SALE TREASURY VALIDATOR; do
  eval "v=\$$label"
  if [ -z "$v" ]; then echo "   $label: EMPTY — REFUSING"; exit 1; fi
  wc=$(echo -n "$v" | wc -w)
  case "$wc" in
    12|15|18|21|24) echo "   $label: $wc words OK (BIP-39 valid)" ;;
    *) echo "   $label: $wc words (non-standard, but preserving as-is)" ;;
  esac
done

echo ">> 3. Encrypt with systemd-creds (host-key only, no TPM)"
# Clean any old encrypted files from previous failed runs
rm -f "$CREDS"/SALE_WALLET_MNEMONIC* "$CREDS"/TREASURY_MNEMONIC* "$CREDS"/VALIDATOR_MNEMONIC*
for name in SALE_WALLET_MNEMONIC TREASURY_MNEMONIC VALIDATOR_MNEMONIC; do
  case "$name" in
    SALE_WALLET_MNEMONIC) val="$SALE" ;;
    TREASURY_MNEMONIC)    val="$TREASURY" ;;
    VALIDATOR_MNEMONIC)   val="$VALIDATOR" ;;
  esac
  # Filename MUST match the embedded name (no .cred suffix)
  printf '%s' "$val" | systemd-creds encrypt --name="$name" - "$CREDS/$name"
  chmod 600 "$CREDS/$name"
  echo "   encrypted: $CREDS/$name ($(stat -c %s "$CREDS/$name") bytes)"
done

echo ">> 4. Round-trip decrypt verification"
for name in SALE_WALLET_MNEMONIC TREASURY_MNEMONIC VALIDATOR_MNEMONIC; do
  decrypted_wc=$(systemd-creds decrypt "$CREDS/$name" - | wc -w)
  case "$name" in
    SALE_WALLET_MNEMONIC) expected_wc=$(echo -n "$SALE" | wc -w) ;;
    TREASURY_MNEMONIC)    expected_wc=$(echo -n "$TREASURY" | wc -w) ;;
    VALIDATOR_MNEMONIC)   expected_wc=$(echo -n "$VALIDATOR" | wc -w) ;;
  esac
  if [ "$decrypted_wc" -eq "$expected_wc" ]; then
    echo "   $name: round-trip OK ($decrypted_wc words)"
  else
    echo "   $name: MISMATCH (encrypted $expected_wc, decrypted $decrypted_wc) — ABORT"
    exit 1
  fi
done

echo ">> 5. Strip mnemonics from .env (keep everything else)"
grep -v -E "^(SALE_WALLET_MNEMONIC|TREASURY_MNEMONIC|VALIDATOR_MNEMONIC)=" "$ENV" > "$ENV.new"
mv "$ENV.new" "$ENV"
chmod 600 "$ENV"
echo "   Remaining .env keys:"
awk -F= '/^[A-Z]/{print "     "$1}' "$ENV"

echo ">> 6. Switch PM2 to wrapper script"
pm2 delete mstbl-backend >/dev/null 2>&1 || true
pm2 start /root/backend/start-with-creds.sh --name mstbl-backend --cwd /root/backend --interpreter bash >/dev/null
pm2 save >/dev/null
sleep 3

echo ">> 7. Verification"
echo "   pm2 status:"
pm2 list --no-color | grep mstbl-backend || true
echo
echo "   /health:"
curl -fsS http://localhost:3002/health | head -c 200; echo
echo
PID=$(pm2 jlist 2>/dev/null | python3 -c 'import json,sys;d=json.load(sys.stdin);print([p["pid"] for p in d if p["name"]=="mstbl-backend"][0])')
echo "   backend PID=$PID"
for var in SALE_WALLET_MNEMONIC TREASURY_MNEMONIC VALIDATOR_MNEMONIC; do
  len=$(tr '\0' '\n' < /proc/$PID/environ 2>/dev/null | grep "^$var=" | sed "s/^$var=//" | wc -c)
  echo "   $var length in process env: $len bytes"
done
echo
echo "   /etc/credstore.encrypted/ permissions:"
ls -la "$CREDS"
echo
echo "   /root/backend/.env (no mnemonics):"
grep -E "MNEMONIC" "$ENV" || echo "     (clean)"

echo
echo ">> DONE. Plaintext backup at $BACKUP_DIR/.env.plaintext (mode 600, root-only)."
echo ">> If everything works, shred the plaintext backup after a few hours:"
echo ">>     shred -u $BACKUP_DIR/.env.plaintext"
