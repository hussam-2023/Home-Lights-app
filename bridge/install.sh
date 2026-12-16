#!/bin/bash
# Installs the Home Lights Lepro bridge on an Ubuntu server. Run with: sudo bash install.sh
set -e
REPO=https://raw.githubusercontent.com/hussam-2023/Home-Lights-app/main/bridge
DIR=/opt/lepro-bridge
if ! swapon --show 2>/dev/null | grep -q .; then
  echo "== Adding 2 GB of swap (extra memory for the small server) =="
  fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
NODE_VER=v20.18.1
case "$(uname -m)" in aarch64|arm64) NARCH=arm64 ;; *) NARCH=x64 ;; esac
if [ ! -x /opt/node/bin/node ]; then
  echo "== Downloading Node.js $NODE_VER =="
  mkdir -p /opt/node
  curl -fsSL https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-$NARCH.tar.xz | tar -xJ -C /opt/node --strip-components=1
fi
export PATH=/opt/node/bin:$PATH
echo "Node.js $(node -v) ready"
mkdir -p $DIR && cd $DIR
curl -fsSL $REPO/bridge.js -o bridge.js
curl -fsSL $REPO/tapo.js -o tapo.js
curl -fsSL $REPO/scenes.js -o scenes.js
[ -f tplink-ca.pem ] || curl -fsSL https://raw.githubusercontent.com/piekstra/tplink-cloud-api/main/tplinkcloud/certs/tplink-ca-chain.pem -o tplink-ca.pem || true
if [ ! -f client_key.pem ]; then
  echo "== Fetching the Lepro app client key (from the public lepro_led add-on) =="
  curl -fsSL https://raw.githubusercontent.com/Sanji78/lepro_led/main/custom_components/lepro_led/client_key.pem -o client_key.pem
fi
chmod 600 client_key.pem
[ -f package.json ] || npm init -y >/dev/null
echo "== Installing bridge parts (a few minutes) =="
npm install --silent --no-audit --no-fund mqtt@5 ws@8 >/dev/null
if [ ! -f /etc/lepro-bridge.env ]; then
  echo "== Settings (typed here only, saved on this server) =="
  read -rp  "Lepro app email: " LE </dev/tty
  read -rsp "Lepro app password: " LP </dev/tty; echo
  read -rsp "Home Lights password (the APP_KEY you set in Cloudflare): " AK </dev/tty; echo
  clean() { printf '%s' "$1" | sed 's/\x1b\[20[01]~//g' | tr -d '\000-\037\177'; }
  LE=$(clean "$LE"); LP=$(clean "$LP"); AK=$(clean "$AK")
  umask 077
  printf 'LEPRO_EMAIL=%s\nLEPRO_PASSWORD=%s\nAPP_KEY=%s\nWORKER_URL=https://home-lights-app.hussam-a-almutairi.workers.dev\nLEPRO_REGION=eu\n' "$LE" "$LP" "$AK" > /etc/lepro-bridge.env
fi
if ! grep -q '^TAPO_EMAIL=' /etc/lepro-bridge.env; then
  echo "== Tapo (office ceiling light). Press Enter to skip =="
  read -rp  "Tapo app email: " TE </dev/tty
  if [ -n "$TE" ]; then
    read -rsp "Tapo app password: " TP </dev/tty; echo
    cleanA() { printf '%s' "$1" | sed 's/\x1b\[20[01]~//g' | LC_ALL=C tr -cd '\040-\176'; }
    TE=$(cleanA "$TE"); TP=$(cleanA "$TP")
    umask 077; printf 'TAPO_EMAIL=%s\nTAPO_PASSWORD=%s\n' "$TE" "$TP" >> /etc/lepro-bridge.env
  fi
fi
cat > /etc/systemd/system/lepro-bridge.service <<UNIT
[Unit]
Description=Home Lights Lepro bridge
After=network-online.target
Wants=network-online.target
[Service]
EnvironmentFile=/etc/lepro-bridge.env
WorkingDirectory=$DIR
ExecStart=/opt/node/bin/node $DIR/bridge.js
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
