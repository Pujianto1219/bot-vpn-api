#!/usr/bin/env bash
# Installer Bot VPN API — AcilOffcial Tunneling
# Pasang langsung di VPS (tanpa panel Pterodactyl):
#   wget -q https://raw.githubusercontent.com/Pujianto1219/bot-vpn-api/main/setup.sh
#   chmod +x setup.sh && ./setup.sh
set -euo pipefail

REPO="https://github.com/Pujianto1219/bot-vpn-api.git"
DIR="${BOT_DIR:-/opt/bot-vpn-api}"
SERVICE="bot-vpn-api"

# --- Banner ---
C='\033[1;36m'; B='\033[1;34m'; G='\033[1;32m'; Y='\033[1;33m'; W='\033[1;37m'; N='\033[0m'
clear 2>/dev/null || true
echo -e "${C}"
cat <<'BANNER'
    ___       _ __  ____  ____      _       __
   /   | ____(_) / / __ \/ __/___  (_)___ _/ /
  / /| |/ ___/ / / / / / / /_/ ___/ / / __ `/ /
 / ___ / /__/ / / / /_/ / __/ /__/ / / /_/ / /
/_/  |_\___/_/_/  \____/_/  \___/_/_/\__,_/_/
BANNER
echo -e "${N}${B}╔══════════════════════════════════════════════════════╗${N}"
echo -e "${B}║${N}  ${W}🤖  BOT VPN API${N}  ${C}—  AcilOffcial Tunneling${N}        ${B}║${N}"
echo -e "${B}║${N}  ${G}SSH • VMess • VLESS • Trojan${N}  ${Y}tanpa auth SSH${N}       ${B}║${N}"
echo -e "${B}║${N}  Telegram : ${C}@AcilOffcial${N}                            ${B}║${N}"
echo -e "${B}║${N}  Website  : ${C}www.acilshop.my.id${N}                      ${B}║${N}"
echo -e "${B}╚══════════════════════════════════════════════════════╝${N}"
echo -e "  ${Y}Installer VPS${N} — ikuti panduannya, ±2 menit selesai."
echo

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
echo -e "${G}✔${N} Node $(node -v) siap."

# --- Sudah terinstal? Tawarkan update tanpa instal ulang ---
if [ -d "$DIR/.git" ] && [ -f "$DIR/.env" ]; then
  echo -e "${Y}ℹ${N} Bot sudah terinstal di $DIR."
  echo "  1) Update saja (data & konfigurasi tetap, tanpa tanya ulang)"
  echo "  2) Instal ulang konfigurasi (tanya token/admin/payment lagi)"
  read -rp "Pilihan [1]: " MODE; MODE="${MODE:-1}"
  if [ "$MODE" = "1" ]; then
    cd "$DIR"
    echo "Versi sebelum: $(git rev-parse --short HEAD)"
    git pull --ff-only
    echo "Versi sesudah: $(git rev-parse --short HEAD)"
    npm install --omit=dev
    systemctl restart "$SERVICE" || true
    sleep 2
    systemctl --no-pager --lines=5 status "$SERVICE" || true
    echo "Update selesai. .env, servers.json, users.json, QRIS tetap utuh."
    exit 0
  fi
fi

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
echo "--- Konfigurasi bot (4 langkah) ---"
echo
echo -e "${C}┌─[1/4]${N} ${W}Token bot Telegram${N}"
echo "      Buat bot di @BotFather, salin tokennya (format 123456:ABC-...)."
ask BOT_TOKEN "Token bot"
echo
echo -e "${C}┌─[2/4]${N} ${W}ID Telegram admin${N}"
echo "      Chat ke @userinfobot untuk melihat ID kamu (angka)."
echo "      Admin bisa lebih dari satu, pisah koma. Contoh: 123456789,987654321"
ask ADMIN_IDS "ID admin"
echo
echo -e "${C}┌─[3/4]${N} ${W}Channel testimoni / wajib join${N}"
echo "      Username channel publik contoh @AcilTestimoni, atau ID channel"
echo "      contoh -1001234567890. Bot harus jadi admin di channel itu."
echo "      Tekan Enter untuk memakai bawaan @AcilTestimoni."
ask CHANNEL_ID "Channel ID" "@AcilTestimoni"

echo
echo -e "${C}┌─[4/4]${N} ${W}Metode pembayaran top up${N}"
echo "  1) Manual QRIS  - user bayar ke QRIS kamu, kirim bukti, admin setujui"
echo "                    (gambar QRIS bawaan AcilShop Cloud, ganti via /qrismanual)"
echo "  2) Midtrans     - QRIS otomatis, butuh Server Key dari dashboard Midtrans"
read -rp "Pilihan [1]: " PAY_CHOICE; PAY_CHOICE="${PAY_CHOICE:-1}"

MIDTRANS_SERVER_KEY=""; MIDTRANS_IS_PRODUCTION="false"
if [ "$PAY_CHOICE" = "2" ]; then
  PAYMENT_MODE="midtrans"
  ask MIDTRANS_SERVER_KEY "Midtrans Server Key"
  read -rp "Mode production? (y/n) [y]: " PROD
  [ "${PROD:-y}" = "y" ] && MIDTRANS_IS_PRODUCTION="true"
else
  PAYMENT_MODE="manual"
  echo "QRIS manual memakai gambar bawaan AcilShop Cloud."
  echo "Ganti kapan saja lewat bot: ketik /qrismanual lalu kirim foto QRIS kamu."
fi

cat > "$DIR/.env" <<EOF
TZ=Asia/Jakarta
BOT_TOKEN=$BOT_TOKEN
ADMIN_IDS=$ADMIN_IDS
CHANNEL_ID=$CHANNEL_ID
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
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now "$SERVICE"
sleep 2
systemctl --no-pager --lines=5 status "$SERVICE" || true

echo
echo -e "${G}╔══════════════════════════════════════════════════════╗${N}"
echo -e "${G}║${N}  ${W}✔  SELESAI — Bot VPN API AcilOffcial berjalan!${N}    ${G}║${N}"
echo -e "${G}╚══════════════════════════════════════════════════════╝${N}"
echo "  Service: $SERVICE"
echo "  Folder : $DIR"
echo "  Log    : journalctl -u $SERVICE -f"
echo "  Restart: systemctl restart $SERVICE"
echo "  Langkah berikutnya:"
echo "  1. Tes bot: kirim /start ke bot kamu di Telegram."
echo "  2. Tambah server VPN dari menu Admin > Kelola Server > Tambah"
echo "     Server Baru. Di VPS server jalankan dulu:"
echo "       acil-api install-service"
echo "       acil-api expose"
echo "     lalu salin api_url + api_token-nya ke bot. Tanpa password SSH."
echo "  3. Ganti gambar QRIS manual: ketik /qrismanual di bot (admin)."
echo -e "${B}════════════════════════════════════════════════════════${N}"
