#!/usr/bin/env bash
# Update Bot VPN API tanpa instal ulang — AcilOffcial Tunneling
#   wget -q -O update.sh https://raw.githubusercontent.com/Pujianto1219/bot-vpn-api/main/update.sh
#   chmod +x update.sh && ./update.sh
# Data aman: .env, servers.json, users.json, dan gambar QRIS tidak disentuh.
set -euo pipefail
DIR="${BOT_DIR:-/opt/bot-vpn-api}"
SERVICE="bot-vpn-api"
if [ ! -d "$DIR/.git" ]; then
  echo "Bot belum terinstal di $DIR. Jalankan setup.sh dulu."; exit 1
fi
cd "$DIR"
echo "Versi sebelum: $(git rev-parse --short HEAD)"
git pull --ff-only
echo "Versi sesudah: $(git rev-parse --short HEAD)"
npm install --omit=dev
systemctl restart "$SERVICE"
sleep 2
systemctl --no-pager --lines=5 status "$SERVICE" || true
echo "Update selesai. Data user, server, dan konfigurasi tetap utuh."
