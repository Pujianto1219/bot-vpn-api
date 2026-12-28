#!/usr/bin/env bash
# Installer Bot VPN API — AcilOffcial Tunneling
# Pasang langsung di VPS (tanpa panel Pterodactyl):
#   wget -q https://raw.githubusercontent.com/Pujianto1219/bot-vpn-api/main/setup.sh
#   chmod +x setup.sh && ./setup.sh
set -euo pipefail

REPO="https://github.com/Pujianto1219/bot-vpn-api.git"
DIR="${BOT_DIR:-/opt/bot-vpn-api}"
SERVICE="bot-vpn-api"

echo "==============================================="
echo "  Bot VPN API — AcilOffcial Tunneling"
echo "  Installer VPS"
echo "==============================================="

if [ "$(id -u)" -ne 0 ]; then
  echo "Jalankan sebagai root: sudo ./setup.sh"; exit 1
fi

# --- Dependensi dasar + Node.js 20 ---
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y git curl ca-certificates
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v\([0-9]*\).*/\1/')" -lt 18 ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
echo "Node $(node -v) siap."

# --- Ambil / perbarui kode ---
if [ -d "$DIR/.git" ]; then
  git -C "$DIR" pull --ff-only
else
  git clone "$REPO" "$DIR"
fi
cd "$DIR"
npm install --omit=dev

# --- Konfigurasi interaktif ---
ask() { local var="$1" prompt="$2" def="${3:-}"; local val=""
  if [ -n "$def" ]; then read -rp "$prompt [$def]: " val; val="${val:-$def}";
  else while [ -z "$val" ]; do read -rp "$prompt: " val; done; fi
  printf -v "$var" '%s' "$val"; }

echo
echo "--- Konfigurasi bot ---"
ask BOT_TOKEN "Token bot Telegram (dari @BotFather)"
ask ADMIN_IDS "ID Telegram admin (pisah koma bila lebih dari satu)"

echo
echo "Pilih metode pembayaran top up:"
echo "  1) Manual QRIS (upload gambar QRIS, admin setujui bukti transfer)"
echo "  2) Midtrans otomatis (butuh Server Key Midtrans)"
read -rp "Pilihan [1]: " PAY_CHOICE; PAY_CHOICE="${PAY_CHOICE:-1}"

MIDTRANS_SERVER_KEY=""; MIDTRANS_IS_PRODUCTION="false"
if [ "$PAY_CHOICE" = "2" ]; then
  PAYMENT_MODE="midtrans"
  ask MIDTRANS_SERVER_KEY "Midtrans Server Key"
  read -rp "Mode production? (y/n) [y]: " PROD
  [ "${PROD:-y}" = "y" ] && MIDTRANS_IS_PRODUCTION="true"
else
  PAYMENT_MODE="manual"
  echo "Masukkan path gambar QRIS di VPS ini, atau tempel URL gambarnya (https://...)."
  echo "Contoh path: /root/qris.png   Contoh URL: https://contoh.com/qris.png"
  while :; do
    ask QRIS_PATH "Path / URL gambar QRIS"
    case "$QRIS_PATH" in
      http://*|https://*)
        if wget -q -O "$DIR/asset/qris_manual.png" "$QRIS_PATH"; then break; fi
        echo "Gagal mengunduh dari URL itu, coba lagi." ;;
      *)
        if [ -f "$QRIS_PATH" ]; then cp "$QRIS_PATH" "$DIR/asset/qris_manual.png"; break; fi
        echo "File tidak ditemukan: $QRIS_PATH"
        echo "Upload dulu gambarnya ke VPS (WinSCP/Termius), atau tempel URL gambarnya." ;;
    esac
  done
  echo "Gambar QRIS tersimpan di asset/qris_manual.png"
fi

cat > "$DIR/.env" <<EOF
TZ=Asia/Jakarta
BOT_TOKEN=$BOT_TOKEN
ADMIN_IDS=$ADMIN_IDS
PAYMENT_MODE=$PAYMENT_MODE
MIDTRANS_SERVER_KEY=$MIDTRANS_SERVER_KEY
MIDTRANS_IS_PRODUCTION=$MIDTRANS_IS_PRODUCTION
SSH_READY_TIMEOUT=10000
SSH_EXEC_TIMEOUT=45000
SERVER_PORT=3000
EOF
chmod 600 "$DIR/.env"

[ -f "$DIR/asset/servers.json" ] || cp "$DIR/asset/servers.example.json" "$DIR/asset/servers.json"
[ -f "$DIR/asset/users.json" ] || echo '{}' > "$DIR/asset/users.json"

# --- Service systemd ---
cat > "/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=Bot VPN API AcilOffcial Tunneling
After=network.target

[Service]
Type=simple
WorkingDirectory=$DIR
EnvironmentFile=$DIR/.env
ExecStart=/usr/bin/node $DIR/index.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now "$SERVICE"
sleep 2
systemctl --no-pager --lines=5 status "$SERVICE" || true

echo
echo "==============================================="
echo "  Selesai. Bot jalan sebagai service $SERVICE"
echo "  Folder : $DIR"
echo "  Log    : journalctl -u $SERVICE -f"
echo "  Restart: systemctl restart $SERVICE"
echo "  Server VPN diisi di: $DIR/asset/servers.json"
echo "  (api_url + api_token untuk mode tanpa SSH)"
echo "==============================================="
