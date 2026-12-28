# Bot VPN API — AcilOffcial Tunneling

Bot Telegram penjualan akun VPN (SSH, VMess, VLESS, Trojan) yang terhubung ke
**acil-api** dari autoscript [AcilOffcial Tunneling](https://github.com/Pujianto1219/autoscript).
Development by **AcilOffcial** · Telegram [@AcilOffcial](https://t.me/AcilOffcial) ·
Website [www.acilshop.my.id](https://www.acilshop.my.id)


## Tampilan Bot

| Menu Utama | Daftar Server |
|---|---|
| ![Menu utama ACILTUNNELING BOT](docs/menu-utama.svg) | ![Daftar server VPN](docs/daftar-server.svg) |

## Cara kerja

- Bot pusat mengelola banyak VPS dari `asset/servers.json`.
- Membuat, trial, dan memperpanjang akun dilakukan lewat acil-api:
  `POST /api/v1/accounts/{protokol}`, `POST /api/v1/trial/{protokol}`,
  `POST /api/v1/accounts/{protokol}/{username}/renew`.
- acil-api hanya mendengar di `127.0.0.1:8899` di VPS pelanggan, jadi bot masuk
  lewat SSH lalu memanggil API dari dalam VPS. Token API dibaca dari
  `/etc/acil-api/token` di VPS itu sendiri, tidak disimpan di bot, dan API
  tidak terekspos ke internet.
- Cek duplikat username, pemakaian kuota, dan status server tetap membaca
  langsung lewat SSH (hanya baca).

Dokumentasi API lengkap: https://install.acilshop.my.id/api-doc

## Persiapan di VPS pelanggan

VPS harus sudah terinstal autoscript AcilOffcial Tunneling, lalu aktifkan API:

```bash
acil-api install-service
curl http://127.0.0.1:8899/health
```

## Persiapan bot

1. Salin `.env.example` menjadi `.env`, isi `BOT_TOKEN` dan kunci Midtrans.
2. Salin `asset/servers.example.json` menjadi `asset/servers.json`, isi daftar
   VPS beserta harga, limit IP, dan kuota per paket.
3. `asset/users.json` mulai dari `{}` dan terisi otomatis.
4. Jalankan:

```bash
npm install
npm start
```

Di Pterodactyl gunakan egg Node.js 18+ dengan startup `node index.js`.

## Keamanan

Jangan commit `.env`, `asset/servers.json`, dan `asset/users.json` — ketiganya
sudah masuk `.gitignore`. File contoh yang aman disediakan sebagai
`.env.example` dan `asset/servers.example.json`.

## Mode tanpa SSH sama sekali

Server yang di `servers.json` punya `api_url` + `api_token` dikelola bot
langsung lewat HTTPS ke acil-api, tanpa password SSH. Server tanpa kedua
field itu tetap memakai jalur SSH lama, jadi migrasi bisa bertahap per server.

Di VPS pelanggan, buka API lewat reverse proxy HTTPS. Contoh Nginx:

```nginx
location /acil-api/ {
    proxy_pass http://127.0.0.1:8899/;
    proxy_set_header Authorization $http_authorization;
}
```

Lalu di bot isi `"api_url": "https://domain-vps/acil-api"` dan
`"api_token"` dari perintah `acil-api token` di VPS itu. Semua operasi bot
(buat akun, trial, renew, cek duplikat, kuota, monitoring, tes koneksi)
berjalan lewat API. Jangan buka port 8899 langsung ke internet tanpa HTTPS.

## Install langsung di VPS (tanpa Pterodactyl)

```bash
wget -q https://raw.githubusercontent.com/Pujianto1219/bot-vpn-api/main/setup.sh
chmod +x setup.sh && ./setup.sh
```

Setup akan memasang Node.js 20, mengambil kode, `npm install`, lalu meminta
**token bot**, **ID admin Telegram**, dan pilihan pembayaran:

- **Manual QRIS** — upload gambar QRIS kamu ke VPS, user membayar lalu
  mengirim foto bukti transfer, admin menekan Setujui/Tolak di Telegram dan
  saldo masuk. Tidak butuh Midtrans.
- **Midtrans** — isi Server Key, top up QRIS otomatis seperti sebelumnya.

Bot berjalan sebagai service systemd `bot-vpn-api`
(`journalctl -u bot-vpn-api -f` untuk log). Daftar server VPN diisi di
`asset/servers.json`.

## Troubleshooting

### Bot tidak merespon setelah `/update`

Bot versi lama service-nya `Restart=on-failure`, jadi setelah update bot
keluar dan systemd tidak menyalakannya lagi. Di VPS bot:

```bash
systemctl restart bot-vpn-api
sed -i 's/Restart=on-failure/Restart=always/' /etc/systemd/system/bot-vpn-api.service
systemctl daemon-reload
```

Setelah itu `/update` berikutnya restart sendiri. Kalau bot tetap diam,
cek `journalctl -u bot-vpn-api -n 30 --no-pager`.

### `acil-api expose` tidak dikenal / invalid choice

Menu di VPS server masih versi lama. Perbarui menu dari installer:

```bash
cd /tmp && rm -f menu.zip && rm -rf menu && wget -q https://install.acilshop.my.id/files/menu/menu.zip && unzip -o -q menu.zip && cp -f menu/* /usr/local/sbin/ && chmod +x /usr/local/sbin/*
acil-api install-service
acil-api expose
```

Catatan: `wget` tidak menimpa `menu.zip` yang sudah ada (tersimpan sebagai
`menu.zip.1`), jadi file lama wajib dihapus dulu seperti di atas.

### Tes koneksi API gagal, menjawab `OK` polos / bukan JSON

Request belum sampai ke acil-api, masih dijawab decoy autoscript. Pastikan
menu sudah versi terbaru lalu jalankan ulang `acil-api expose` (memasang
`location ^~ /acil-api/` di server block utama). Uji dari luar VPS:

```bash
curl -s https://domain-server/acil-api/health
# harus menjawab JSON {"status": true, ...}, bukan OK polos
```

Curl dari dalam VPS server itu sendiri bisa menjawab 404, itu normal;
yang penting jawaban dari luar / dari VPS bot.

### Token API terlanjur terlihat orang

Ganti token di VPS server, lalu perbarui di bot lewat
Admin → Kelola Server → Edit Server → Ubah API Token:

```bash
rm -f /etc/acil-api/token
systemctl restart acil-api
acil-api expose
```

## Backup & Restore satu zip

Auto backup tiap 12 jam dikirim ke admin sebagai **satu file zip** berisi
`users.json`, `servers.json`, `config.json`, `topup_status.json`,
`qris_manual.png`, dan `.env`. Backup manual: ketik `/backup` atau menu
Admin → Backup Manual. Zip ini rahasia karena berisi token bot dan token
API server.

Restore tanpa masuk VPS: ketik `/restore` (atau menu Admin → Restore
Data), lalu kirim file zip backup-nya ke bot. Bot memvalidasi isi zip,
mengirim backup kondisi sekarang sebagai pengaman, menimpa data, lalu
restart sendiri.
