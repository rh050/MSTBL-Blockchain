set -e
echo "=== unattended-upgrades reboot config ==="
grep -E 'Automatic-Reboot|Mail|Origins' /etc/apt/apt.conf.d/50unattended-upgrades 2>/dev/null | head -20
echo
echo "=== caddy capabilities ==="
caddy help add-package 2>&1 | head -3 || true
echo
echo "=== backend path ==="
ls -la /root/backend 2>/dev/null
ls /root/back* 2>/dev/null
echo
echo "=== pm2 paths ==="
pm2 describe mstbl-backend 2>/dev/null | grep -E 'exec cwd|script path|exec mode|status'
echo "---"
pm2 describe mstbl-frontend 2>/dev/null | grep -E 'exec cwd|script path|exec mode|status'
echo
echo "=== git in /root ==="
ls /root/.git 2>/dev/null && echo "GIT REPO IN /root" || echo "no git in /root"
find /root -maxdepth 3 -name .git -type d 2>/dev/null | head -10
