#!/bin/bash
# Installs the Home Lights Lepro bridge on an Ubuntu server. Run with: sudo bash install.sh
set -e
REPO=https://raw.githubusercontent.com/hussam-2023/Home-Lights-app/main/bridge
DIR=/opt/lepro-bridge
echo "== Installing Node.js =="
if command -v apt-get >/dev/null; then
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs npm curl >/dev/null
else
  dnf -y -q module reset nodejs >/dev/null 2>&1 || true
  dnf -y -q module enable nodejs:20 >/dev/null 2>&1 || dnf -y -q module enable nodejs:18 >/dev/null 2>&1 || true
  dnf install -y -q nodejs npm curl >/dev/null
fi
NODEV=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODEV" -lt 18 ]; then echo "Node.js $NODEV is too old (need 18+)."; exit 1; fi
echo "Node.js $(node -v) ready"
mkdir -p $DIR && cd $DIR
curl -fsSL $REPO/bridge.js -o bridge.js
if [ ! -f client_key.pem ]; then
  echo "== Fetching the Lepro app client key (from the public lepro_led add-on) =="
  curl -fsSL https://raw.githubusercontent.com/Sanji78/lepro_led/main/custom_components/lepro_led/client_key.pem -o client_key.pem
fi
chmod 600 client_key.pem
[ -f package.json ] || npm init -y >/dev/null
npm install --silent --no-audit --no-fund mqtt@5 ws@8 >/dev/null
if [ ! -f /etc/lepro-bridge.env ]; then
  echo "== Settings (typed here only, saved on this server) =="
  read -rp  "Lepro app email: " LE </dev/tty
  read -rsp "Lepro app password: " LP </dev/tty; echo
  read -rsp "Home Lights password (the APP_KEY you set in Cloudflare): " AK </dev/tty; echo
  umask 077
  printf 'LEPRO_EMAIL=%s\nLEPRO_PASSWORD=%s\nAPP_KEY=%s\nWORKER_URL=https://home-lights-app.hussam-a-almutairi.workers.dev\nLEPRO_REGION=eu\n' "$LE" "$LP" "$AK" > /etc/lepro-bridge.env
fi
cat > /etc/systemd/system/lepro-bridge.service <<UNIT
[Unit]
Description=Home Lights Lepro bridge
After=network-online.target
Wants=network-online.target
[Service]
EnvironmentFile=/etc/lepro-bridge.env
WorkingDirectory=$DIR
ExecStart=$(command -v node) $DIR/bridge.js
Restart=always
RestartSec=20
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now lepro-bridge >/dev/null 2>&1
systemctl restart lepro-bridge
echo "== Started. Last messages: =="
sleep 12
journalctl -u lepro-bridge -n 15 --no-pager -o cat
