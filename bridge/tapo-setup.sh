#!/bin/bash
# Adds (or replaces) the Tapo login in the bridge settings and restarts it. Run with sudo.
set -e
REPO=https://raw.githubusercontent.com/hussam-2023/Home-Lights-app/${REF:-main}/bridge
cd /opt/lepro-bridge
curl -fsSL $REPO/bridge.js -o bridge.js
curl -fsSL $REPO/tapo.js -o tapo.js
[ -s tplink-ca.pem ] || curl -fsSL https://raw.githubusercontent.com/piekstra/tplink-cloud-api/main/tplinkcloud/certs/tplink-ca-chain.pem -o tplink-ca.pem || true
sed -i '/^TAPO_/d' /etc/lepro-bridge.env
read -rp  "Tapo app email: " TE </dev/tty
read -rsp "Tapo app password: " TP </dev/tty; echo
cleanA() { printf '%s' "$1" | sed 's/\x1b\[20[01]~//g' | LC_ALL=C tr -cd '\040-\176'; }
TE=$(cleanA "$TE"); TP=$(cleanA "$TP")
printf 'TAPO_EMAIL=%s\nTAPO_PASSWORD=%s\n' "$TE" "$TP" >> /etc/lepro-bridge.env
echo "Saved (email ${#TE} chars, password ${#TP} chars). Restarting..."
systemctl reset-failed lepro-bridge 2>/dev/null || true
systemctl restart lepro-bridge
sleep 15
journalctl -u lepro-bridge -n 10 --no-pager -o cat
