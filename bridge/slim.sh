#!/bin/bash
# Frees memory on the 1 GB server: turns off background jobs that are not needed for the bridge.
for u in dnf-makecache.timer dnf-makecache.service packagekit.service oracle-cloud-agent.service oracle-cloud-agent-updater.service; do
  systemctl list-unit-files "$u" >/dev/null 2>&1 && systemctl disable --now "$u" >/dev/null 2>&1 && echo "turned off $u"
done
cd /opt/lepro-bridge
if /opt/node/bin/node -e "require('./node_modules/mqtt');require('./node_modules/ws')" 2>/dev/null; then echo "bridge parts OK"; else echo "bridge parts BROKEN"; fi
free -m | head -2
systemctl is-active lepro-bridge
journalctl -u lepro-bridge -n 6 --no-pager -o cat
