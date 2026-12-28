const fs = require('fs');
const { readServers } = require('./server.js');
const {
    formatDetailAkun,
    formatRenewAkun,
    fetchUsageQuota,
    formatBytes,
    escapeHtml
} = require('./detailakun.js');
const { hitungHarga } = require('./diskon.js');
const { createAccountCommand, renewAccountCommand, hasApi, callApi, runAccountAction } = require('./api.js');

const dbPath = './asset/users.json';
const CHANNEL_USERNAME = '@AcilTestimoni';
const VALID_TYPES = ['ssh', 'vmess', 'vless', 'trojan'];

function readDB() {
    if (!fs.existsSync(dbPath)) return {};
    return JSON.parse(fs.readFileSync(dbPath, 'utf8'));
}

function writeDB(data) {
    const tmpPath = `${dbPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, dbPath);
}

function parseRemoteJson(res) {
    if (!res) return null;
    if (typeof res === 'object' && res.status === true && res.accounts) return res;
    const raw = typeof res === 'string' ? res : (typeof res.raw === 'string' ? res.raw : '');
    const start = raw.indexOf('{');
    if (start === -1) return null;
    try {
        return JSON.parse(raw.slice(start).trim());
    } catch {
        return null;
    }
}

// 1 perintah batch (Base64 aman) untuk cek eksistensi, exp aktual, status lock, & usage kuota
function buildRenewCheckCommand(type, usernames) {
    const proto = String(type || '').toUpperCase();
    const safeUsers = [...new Set(usernames.filter((u) => /^[a-zA-Z0-9._-]{1,32}$/.test(String(u || ''))))];

    const script = `
TODAY=$(date +%Y-%m-%d)
TODAY_TS=$(date -d "$TODAY 00:00:00" +%s 2>/dev/null || echo 0)
PROTO="${proto}"
CFG="/etc/xray/config.json"

printf '{"status":true,"server_date":"%s","accounts":{' "$TODAY"
FIRST=1

for U in ${safeUsers.join(' ')}; do
  EXISTS="false"
  EXP=""
  EXPIRED="false"
  LOCKED="false"
  QLIM=0
  QUSED=0

  if [ "$PROTO" = "SSH" ]; then
    if id -- "$U" >/dev/null 2>&1; then
      EXISTS="true"
      ERAW=$(LC_ALL=C chage -l "$U" 2>/dev/null | awk -F': ' '/Account expires/ {print $2; exit}')
      if [ -n "$ERAW" ] && [ "$ERAW" != "never" ]; then
        EXP=$(LC_ALL=C date -d "$ERAW" +%Y-%m-%d 2>/dev/null || echo "")
      fi
      PST=$(LC_ALL=C passwd -S "$U" 2>/dev/null | awk '{print $2}')
      if [ "$PST" = "L" ] || [ "$PST" = "LK" ]; then
        LOCKED="true"
      fi
    fi
    [ -r "/etc/kyt/limit/ssh/quota/$U" ] && QLIM=$(tr -dc '0-9' < "/etc/kyt/limit/ssh/quota/$U")
    [ -r "/etc/limit/ssh/$U" ] && QUSED=$(tr -dc '0-9' < "/etc/limit/ssh/$U")
  else
    case "$PROTO" in
      VMESS)  MK="###"; DIR="vmess";  DB="/etc/vmess/.vmess.db" ;;
      VLESS)  MK="#&";  DIR="vless";  DB="/etc/vless/.vless.db" ;;
      TROJAN) MK="#!";  DIR="trojan"; DB="/etc/trojan/.trojan.db" ;;
    esac

    if [ -r "$CFG" ]; then
      CINFO=$(awk -v mk="$MK" -v u="$U" '
        { sub(/\\r$/, "") }
        $1 == mk && $2 == u {
          e = $3; lk = 0;
          if (getline nl > 0) { if (nl ~ /LOCKED/) lk = 1 }
          print e "\\t" lk;
          exit;
        }
      ' "$CFG")
      if [ -n "$CINFO" ]; then
        EXISTS="true"
        EXP=$(printf '%s' "$CINFO" | cut -f1)
        [ "$(printf '%s' "$CINFO" | cut -f2)" = "1" ] && LOCKED="true"
      fi
    fi

    if [ "$EXISTS" = "false" ] && [ -r "$DB" ]; then
      DEXP=$(awk -v u="$U" '
        { sub(/\\r$/, "") }
        ($1 == "###" || $1 == "#&#" || $1 == "#&" || $1 == "#!") && $2 == u { e = $3 }
        END { if (e != "") print e }
      ' "$DB")
      if [ -n "$DEXP" ]; then
        EXISTS="true"
        EXP="$DEXP"
        LOCKED="true"
      fi
    fi

    [ -r "/etc/$DIR/$U" ] && QLIM=$(tr -dc '0-9' < "/etc/$DIR/$U")
    [ -r "/etc/limit/$DIR/$U" ] && QUSED=$(tr -dc '0-9' < "/etc/limit/$DIR/$U")
  fi

  [ -z "$QLIM" ] && QLIM=0
  [ -z "$QUSED" ] && QUSED=0

  if [ -n "$EXP" ]; then
    ETS=$(date -d "$EXP 00:00:00" +%s 2>/dev/null || echo 0)
    if [ "$ETS" -gt 0 ] && [ "$TODAY_TS" -gt 0 ] && [ "$ETS" -le "$TODAY_TS" ]; then
      EXPIRED="true"
    fi
  fi

  [ "$FIRST" -eq 0 ] && printf ','
  FIRST=0
  printf '"%s":{"exists":%s,"exp":"%s","expired":%s,"locked":%s,"quota_limit":%s,"quota_used":%s}' \\
    "$U" "$EXISTS" "$EXP" "$EXPIRED" "$LOCKED" "$QLIM" "$QUSED"
done
printf '}}\\n'
`;

    const b64 = Buffer.from(script, 'utf8').toString('base64');
    return `echo '${b64}' | base64 -d | bash`;
}

const renewSessions = {};

module.exports = (bot, runRemoteBash) => {
    bot.on('cancel_input', (chatId, status) => {
        if (renewSessions[chatId]) {
            delete renewSessions[chatId];
            status.cancelled = true;
        }
    });

    bot.on('callback_query', async (query) => {
        const chatId = query.message.chat.id;
        const action = query.data;

        // ==========================================
        // A. KETIKA TOMBOL RENEW VPN DIKLIK (Contoh: renew_ssh_sg1)
        // ==========================================
        if (action.startsWith('renew_') && !action.startsWith('rnw')) {
            const parts = action.split('_');
            const type = (parts[1] || '').toLowerCase();
            const serverId = parts.slice(2).join('_');

            if (!VALID_TYPES.includes(type)) {
                return bot.answerCallbackQuery(query.id, { text: 'Jenis layanan tidak valid!' }).catch(() => {});
            }

            const typeUpper = type.toUpperCase();
            const db = readDB();
            if (!db[chatId] || !Array.isArray(db[chatId].akun) || db[chatId].akun.length === 0) {
                bot.answerCallbackQuery(query.id).catch(() => {});
                return bot.sendMessage(chatId, '❌ Anda belum pernah membuat akun apapun melalui bot ini.', { parse_mode: 'HTML' });
            }

            const daftarServer = readServers();
            const srvData = daftarServer.find((s) => String(s.id) === String(serverId));
            if (!srvData) {
                return bot.answerCallbackQuery(query.id, { text: 'Server tidak ditemukan atau sudah dinonaktifkan!', show_alert: true }).catch(() => {});
            }
            const srvName = String(srvData.nama || serverId).split('(')[0].trim();

            // Filter akun non-trial sesuai jenis layanan & server yang dipilih (simpan index asli di DB)
            const akunTersedia = db[chatId].akun
                .map((akun, idx) => ({ akun, dbIdx: idx }))
                .filter(({ akun }) =>
                    akun &&
                    !akun.is_trial &&
                    String(akun.jenis || '').toUpperCase() === typeUpper &&
                    String(akun.server_id || '') === String(serverId)
                );

            if (akunTersedia.length === 0) {
                bot.answerCallbackQuery(query.id).catch(() => {});
                return bot.sendMessage(
                    chatId,
                    `❌ Anda belum memiliki akun <b>${escapeHtml(typeUpper)}</b> di server <b>${escapeHtml(srvName)}</b>.`,
                    { parse_mode: 'HTML' }
                );
            }

            bot.answerCallbackQuery(query.id).catch(() => {});
            const loading = await bot.sendMessage(
                chatId,
                `⏳ <i>Memeriksa status & pemakaian kuota ${escapeHtml(typeUpper)} di server ${escapeHtml(srvName)}...</i>`,
                { parse_mode: 'HTML' }
            );

            try {
                const usernames = akunTersedia.map(({ akun }) => akun.username);
                const rawRes = hasApi(srvData)
                    ? await callApi(srvData, 'POST', '/api/v1/accounts/check',
                        { items: usernames.map((u) => `${type.toUpperCase()}:${u}`) })
                    : await runRemoteBash(buildRenewCheckCommand(type, usernames), srvData);
                const parsed = parseRemoteJson(rawRes);

                if (parsed && parsed.accounts) {
                    for (const [k, v] of Object.entries(parsed.accounts)) {
                        if (k.includes(':')) parsed.accounts[k.split(':').slice(1).join(':')] = v;
                    }
                }
                if (!parsed || !parsed.accounts) {
                    throw new Error('Respon server tidak valid saat memeriksa status akun.');
                }

                const keyboardAkun = [];
                let textListAkun = `🔄 <b>𝐏𝐈𝐋𝐈𝐇 𝐀𝐊𝐔𝐍 𝐑𝐄𝐍𝐄𝐖 (${escapeHtml(typeUpper)})</b>\n`;
                textListAkun += `🌐 Server: <b>${escapeHtml(srvName)}</b>\n\n`;
                textListAkun += `<blockquote>`;

                akunTersedia.forEach(({ akun, dbIdx }, idx) => {
                    const st = parsed.accounts[akun.username] || {};
                    const isExist = st.exists === true;
                    const liveExp = st.exp || (akun.expired ? String(akun.expired).substring(0, 10) : '-');
                    const flag = isExist ? '1' : '0';
                    const prefix = idx === akunTersedia.length - 1 ? '└' : '├';

                    // Format ringkas pemakaian kuota jika akun masih ada di server
                    let quotaNote = '';
                    if (isExist) {
                        const usedStr = formatBytes(st.quota_used || 0);
                        quotaNote = st.quota_limit > 0
                            ? ` • ${usedStr}/${formatBytes(st.quota_limit)}`
                            : ` • ${usedStr}`;
                    }

                    let statusText = 'Exp/Dihapus';
                    let btnSuffix = '(Buat Ulang)';
                    if (isExist) {
                        if (st.expired) {
                            statusText = `Expired • ${liveExp}${quotaNote}`;
                            btnSuffix = `(Exp: ${liveExp})`;
                        } else if (st.locked) {
                            statusText = `Terkunci • ${liveExp}${quotaNote}`;
                            btnSuffix = `(Locked)`;
                        } else {
                            statusText = `Aktif • ${liveExp}${quotaNote}`;
                            btnSuffix = `(Exp: ${liveExp})`;
                        }
                    }

                    textListAkun += `${prefix} <code>${escapeHtml(akun.username)}</code> — <i>${escapeHtml(statusText)}</i>\n`;

                    // Sertakan serverId agar tidak tertukar jika username sama di beda server
                    let cbData = `rnw|${type}|${flag}|${serverId}|${akun.username}`;
                    if (Buffer.byteLength(cbData, 'utf8') > 64) {
                        cbData = `rnwi|${dbIdx}|${flag}`;
                    }

                    keyboardAkun.push([{
                        text: `${akun.username} ${btnSuffix}`,
                        callback_data: cbData,
                        style: isExist && !st.expired && !st.locked ? 'success' : 'danger'
                    }]);
                });

                textListAkun += `</blockquote>\n\n`;
                textListAkun += `<i>Keterangan Tombol:\n├ Hijau : Aktif (Tambah hari)\n└ Merah : Terkunci / Exp / Dihapus (Perpanjang atau buat ulang)</i>\n\n`;
                textListAkun += `<i>Silakan pilih akun di bawah ini untuk diperpanjang:</i>`;

                keyboardAkun.push([
                    { text: 'Kembali Pilih Server', callback_data: 'menu_renew_main', style: 'primary' },
                    { text: 'Menu Utama', callback_data: 'cek_join_channel', style: 'danger' }
                ]);

                bot.editMessageText(textListAkun, {
                    chat_id: chatId,
                    message_id: loading.message_id,
                    parse_mode: 'HTML',
                    reply_markup: { inline_keyboard: keyboardAkun }
                });
            } catch (err) {
                bot.editMessageText(`❌ <b>Gagal mengecek server:</b> <code>${escapeHtml(err?.message || err)}</code>`, {
                    chat_id: chatId,
                    message_id: loading.message_id,
                    parse_mode: 'HTML'
                });
            }
        }

        // ==========================================
        // B. KETIKA SALAH SATU NAMA AKUN DIKLIK
        // ==========================================
        else if (action.startsWith('rnw|') || action.startsWith('rnwi|') || action.startsWith('rnw_')) {
            const db = readDB();
            if (!db[chatId] || !Array.isArray(db[chatId].akun)) {
                return bot.answerCallbackQuery(query.id, { text: 'Data akun tidak ditemukan!', show_alert: true }).catch(() => {});
            }

            let type = '';
            let isExist = false;
            let akunDB = null;

            if (action.startsWith('rnw|')) {
                const [, t, f, sid, ...uParts] = action.split('|');
                const uname = uParts.join('|');
                type = (t || '').toLowerCase();
                isExist = f === '1';
                akunDB = db[chatId].akun.find(
                    (a) =>
                        a &&
                        !a.is_trial &&
                        String(a.jenis || '').toUpperCase() === type.toUpperCase() &&
                        String(a.server_id || '') === String(sid) &&
                        a.username === uname
                );
            } else if (action.startsWith('rnwi|')) {
                const [, idxStr, f] = action.split('|');
                const idx = parseInt(idxStr, 10);
                isExist = f === '1';
                if (Number.isInteger(idx) && db[chatId].akun[idx]) {
                    akunDB = db[chatId].akun[idx];
                    type = String(akunDB.jenis || '').toLowerCase();
                }
            } else {
                // Kompatibilitas tombol lama (rnw_type_flag_user)
                const parts = action.split('_');
                type = (parts[1] || '').toLowerCase();
                isExist = parts[2] === '1';
                const uname = parts.slice(3).join('_');
                akunDB = db[chatId].akun.find(
                    (a) => a && !a.is_trial && String(a.jenis || '').toUpperCase() === type.toUpperCase() && a.username === uname
                );
            }

            if (!akunDB || !VALID_TYPES.includes(type)) {
                return bot.answerCallbackQuery(query.id, { text: 'Akun tidak ditemukan!', show_alert: true }).catch(() => {});
            }

            const daftarServer = readServers();
            const serverData = daftarServer.find((s) => String(s.id) === String(akunDB.server_id));
            if (!serverData) {
                return bot.answerCallbackQuery(query.id, { text: 'Server tidak ditemukan!', show_alert: true }).catch(() => {});
            }

            const { harga, isReseller, persen } = hitungHarga(db[chatId], serverData.harga_per_hari);
            const rpHari = new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0 }).format(harga);
            const tagDiskon = isReseller ? ` <i>(👑 -${persen}%)</i>` : '';

            const optsCancel = {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [[{ text: '❌ BATALKAN', callback_data: 'cancel_renew' }]]
                }
            };

            if (isExist) {
                renewSessions[chatId] = {
                    step: 'HARI_RENEW',
                    type,
                    data: { user: akunDB.username, isExist: true, serverData }
                };
                bot.sendMessage(
                    chatId,
                    `Akun: <b>${escapeHtml(akunDB.username)}</b> (🟢 Terdaftar di Server)\nPaket: <b>${escapeHtml(serverData.nama)}</b>\n\nSilakan ketik <b>Masa Aktif / Hari</b> tambahan:\n<i>(Tarif: Rp ${rpHari} / Hari${tagDiskon})</i>`,
                    optsCancel
                );
            } else {
                renewSessions[chatId] = {
                    step: type === 'ssh' ? 'RECREATE_SSH_PASS' : 'HARI_RENEW',
                    type,
                    data: { user: akunDB.username, isExist: false, serverData }
                };

                let msgText = `Akun: <b>${escapeHtml(akunDB.username)}</b> (🔴 Terhapus di Server)\nPaket: <b>${escapeHtml(serverData.nama)}</b>\n<i>(Akun akan dibuat ulang sesuai spesifikasi paket ini)</i>\n\n`;
                if (type === 'ssh') {
                    msgText += `Silakan ketik <b>Password Baru</b> untuk akun ini:\n<i>(Maksimal 6 karakter, hanya huruf & angka)</i>:`;
                } else {
                    msgText += `Silakan ketik <b>Masa Aktif / Hari</b>:\n<i>(Tarif: Rp ${rpHari} / Hari${tagDiskon})</i>`;
                }
                bot.sendMessage(chatId, msgText, optsCancel);
            }

            bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // ==========================================
        // C. BATALKAN SESI RENEW
        // ==========================================
        else if (action === 'cancel_renew') {
            if (renewSessions[chatId]) {
                delete renewSessions[chatId];
                bot.editMessageText('❌ <b>Proses perpanjangan akun dibatalkan.</b>', {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: 'HTML'
                }).catch(() => {});
                return bot.answerCallbackQuery(query.id).catch(() => {});
            }
            return bot.answerCallbackQuery(query.id, { text: 'Sesi sudah tidak aktif.' }).catch(() => {});
        }

        // ==========================================
        // D. EKSEKUSI RENEW / RECREATE SETELAH KONFIRMASI
        // ==========================================
        else if (action === 'exec_renew') {
            if (!renewSessions[chatId]) {
                return bot.answerCallbackQuery(query.id, { text: 'Sesi sudah tidak aktif.', show_alert: true }).catch(() => {});
            }

            const session = renewSessions[chatId];
            const { type, data } = session;
            const { user, isExist, serverData, hari, totalHarga, pass } = data;

            if (!user || !hari || !Number.isFinite(totalHarga) || (!isExist && type === 'ssh' && !pass)) {
                return bot.answerCallbackQuery(query.id, {
                    text: 'Data belum lengkap, silakan selesaikan input terlebih dahulu.',
                    show_alert: true
                }).catch(() => {});
            }

            bot.answerCallbackQuery(query.id).catch(() => {});

            // Cek ulang saldo tepat sebelum eksekusi ke VPS
            const cekDb = readDB();
            if (!cekDb[chatId] || Number(cekDb[chatId].saldo || 0) < totalHarga) {
                delete renewSessions[chatId];
                return bot.editMessageText('❌ <b>Saldo tidak mencukupi!</b> Silakan Top Up terlebih dahulu.', {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: 'HTML'
                });
            }

            // Hapus sesi lebih dulu agar anti double-click
            delete renewSessions[chatId];

            const msgTindakan = isExist ? 'memperpanjang' : 'membuat ulang';
            bot.editMessageText(
                `⏳ <i>Saldo cukup. Memproses ${msgTindakan} ${escapeHtml(type.toUpperCase())} di ${escapeHtml(serverData.nama)}...</i>`,
                {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: 'HTML'
                }
            ).catch(() => {});

            const pktLimit = (serverData.limit !== undefined && serverData.limit !== null) ? Number(serverData.limit) : 1;
            const pktQuota = Number(serverData.quota || 0);

            // Perpanjang / buat ulang akun lewat acil-api autoscript
            const command = isExist
                ? renewAccountCommand(type, { username: user, days: hari, iplimit: 0, quota_gb: 0 })
                : createAccountCommand(type, {
                    username: user, password: pass, days: hari, iplimit: pktLimit, quota_gb: pktQuota,
                });

            try {
                const hasil = isExist
                    ? await runAccountAction(runRemoteBash, serverData, 'POST',
                        `/api/v1/accounts/${type}/${encodeURIComponent(user)}/renew`,
                        { days: Number(hari), iplimit: 0, quota_gb: 0 }, command)
                    : await runAccountAction(runRemoteBash, serverData, 'POST',
                        `/api/v1/accounts/${type}`,
                        { username: user, ...(type === 'ssh' ? { password: pass } : {}), days: Number(hari), iplimit: pktLimit, quota_gb: pktQuota },
                        command);

                if (hasil && hasil.status === true && hasil.data) {
                    // Ambil pemakaian kuota aktual untuk ditampilkan pada struk renew
                    let liveStats = null;
                    if (isExist) {
                        liveStats = await fetchUsageQuota(type, user, serverData, runRemoteBash);
                    }

                    const freshDb = readDB();
                    if (!freshDb[chatId]) freshDb[chatId] = { saldo: 0, akun: [] };
                    if (!Array.isArray(freshDb[chatId].akun)) freshDb[chatId].akun = [];

                    freshDb[chatId].saldo = Number(freshDb[chatId].saldo || 0) - totalHarga;

                    const indexAkun = freshDb[chatId].akun.findIndex(
                        (a) =>
                            a &&
                            !a.is_trial &&
                            a.username === user &&
                            String(a.jenis || '').toUpperCase() === type.toUpperCase() &&
                            String(a.server_id || '') === String(serverData.id)
                    );

                    const newExpired = hasil.data.expired || (liveStats && liveStats.expired) || '-';

                    if (indexAkun !== -1) {
                        const target = freshDb[chatId].akun[indexAkun];
                        target.expired = newExpired;
                        delete target.exp_sejak;
                        target.notif_exp_sent = false;
                        target.notif_quota_sent = false;
                        target.notif_ip_sent = false;
                        delete target.notif_ip_at;

                        if (isExist) {
                            if (target.detail) {
                                target.detail.expired = newExpired;
                                target.detail.locked = false;
                                if (liveStats) {
                                    target.detail.quota_limit = liveStats.quota_limit;
                                    target.detail.quota_used = liveStats.quota_used;
                                }
                            }
                        } else {
                            target.limit_ip = pktLimit;
                            target.limit_quota_gb = pktQuota;
                            target.detail = hasil.data;
                        }
                    }
                    writeDB(freshDb);

                    const displayData = isExist
                        ? {
                            ...hasil.data,
                            ...(liveStats || {}),
                            expired: newExpired
                        }
                        : hasil.data;

                    const textSuccess = isExist
                        ? formatRenewAkun(type, serverData, displayData, hari, totalHarga, freshDb[chatId].saldo)
                        : formatDetailAkun(
                            type,
                            serverData,
                            displayData,
                            freshDb[chatId].saldo,
                            false,
                            `✨AKUN ${type.toUpperCase()} DIBUAT ULANG✨`,
                            totalHarga
                        );

                    bot.editMessageText(textSuccess, {
                        chat_id: chatId,
                        message_id: query.message.message_id,
                        parse_mode: 'HTML',
                        disable_web_page_preview: true,
                        reply_markup: {
                            inline_keyboard: [[{ text: '🔙 KEMBALI KE MENU', callback_data: 'cek_join_channel' }]]
                        }
                    });

                    const rawUser = String(
                        query.from.username || freshDb[chatId]?.username || query.from.first_name || `User ${String(chatId).slice(-4)}`
                    ).replace(/[<>&]/g, '');
                    const displayUser = rawUser.includes(' ') ? rawUser : `@${rawUser}`;
                    const srvName = String(serverData.nama || serverData.id).split('(')[0].trim();
                    const nominalStr = new Intl.NumberFormat('id-ID').format(totalHarga);
                    const waktuWIB = new Date().toLocaleString('id-ID', {
                        timeZone: 'Asia/Jakarta',
                        dateStyle: 'short',
                        timeStyle: 'short'
                    }) + ' WIB';
                    const judulNotif = isExist ? 'Perpanjangan Akun VPN Berhasil' : 'Pembuatan Ulang Akun VPN Berhasil';

                    const notifChannel =
                        `<b>${judulNotif}</b>\n` +
                        `<blockquote>` +
                        `├ User    : ${displayUser}\n` +
                        `├ Layanan : <b>${escapeHtml(type.toUpperCase())}</b>\n` +
                        `├ Server  : <b>${escapeHtml(srvName)}</b>\n` +
                        `├ Durasi  : ${hari} Hari\n` +
                        `├ Harga   : <b>Rp ${nominalStr}</b>\n` +
                        `└ Waktu   : ${waktuWIB}` +
                        `</blockquote>`;

                    bot.sendMessage(CHANNEL_USERNAME, notifChannel, {
                        parse_mode: 'HTML',
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: 'Order VPN Otomatis', url: 'https://t.me/ZivpnCilz_bot', style: 'primary' }]
                            ]
                        }
                    }).catch(() => {});

                } else {
                    const errMsg = escapeHtml(hasil?.message || hasil?.raw || 'Respon tidak dikenal dari server.');
                    bot.editMessageText(`❌ <b>Gagal:</b>\n${errMsg}`, {
                        chat_id: chatId,
                        message_id: query.message.message_id,
                        parse_mode: 'HTML'
                    });
                }
            } catch (err) {
                bot.editMessageText(`❌ <b>Error Sistem:</b>\n<code>${escapeHtml(err?.message || err)}</code>`, {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: 'HTML'
                });
            }
        }
    });

    // ==========================================
    // 2. TANGKAP INPUT DATA & TAMPILKAN KONFIRMASI
    // ==========================================
    bot.on('message', async (msg) => {
        const chatId = msg.chat.id;
        const text = msg.text;

        if (!text || text.startsWith('/') || !renewSessions[chatId]) return;

        const session = renewSessions[chatId];
        const { type, data } = session;
        const serverData = data.serverData;

        const optsCancel = {
            parse_mode: 'HTML',
            reply_markup: {
                inline_keyboard: [[{ text: '❌ BATALKAN', callback_data: 'cancel_renew' }]]
            }
        };

        if (session.step === 'RECREATE_SSH_PASS') {
            const cleanPass = text.trim();
            if (!/^[a-zA-Z0-9]{1,6}$/.test(cleanPass)) {
                return bot.sendMessage(
                    chatId,
                    '❌ Password hanya boleh huruf & angka (maksimal 6 karakter, tanpa spasi/simbol)! Ketik ulang:',
                    optsCancel
                );
            }
            data.pass = cleanPass;
            session.step = 'HARI_RENEW';

            const db = readDB();
            if (!db[chatId]) {
                delete renewSessions[chatId];
                return bot.sendMessage(chatId, '❌ Data pengguna tidak ditemukan. Ketik /start.');
            }

            const { harga, isReseller, persen } = hitungHarga(db[chatId], serverData.harga_per_hari);
            const rpHari = new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0 }).format(harga);
            const tagDiskon = isReseller ? ` <i>(👑 -${persen}%)</i>` : '';

            bot.sendMessage(
                chatId,
                `Password: <b>${escapeHtml(cleanPass)}</b>\n\nTerakhir, ketik <b>Masa Aktif / Hari</b>:\n<i>(Tarif: Rp ${rpHari} / Hari${tagDiskon})</i>`,
                optsCancel
            );
            return;
        }

        if (session.step === 'HARI_RENEW') {
            const rawHari = text.trim();
            if (!/^\d+$/.test(rawHari)) {
                return bot.sendMessage(chatId, '❌ Hari harus angka bulat minimal 1! Ketik ulang:', optsCancel);
            }
            const hari = parseInt(rawHari, 10);
            if (hari < 1 || hari > 3650) {
                return bot.sendMessage(chatId, '❌ Masa aktif harus antara 1 sampai 3650 hari! Ketik ulang:', optsCancel);
            }

            const db = readDB();
            if (!db[chatId]) {
                delete renewSessions[chatId];
                return bot.sendMessage(chatId, '❌ Data pengguna tidak ditemukan. Ketik /start.');
            }

            const { harga, isReseller, persen } = hitungHarga(db[chatId], serverData.harga_per_hari);
            const totalHarga = hari * harga;
            const saldoUser = Number(db[chatId].saldo || 0);

            if (saldoUser < totalHarga) {
                delete renewSessions[chatId];
                const formatKurang = new Intl.NumberFormat('id-ID', {
                    style: 'currency',
                    currency: 'IDR'
                }).format(totalHarga - saldoUser);
                return bot.sendMessage(
                    chatId,
                    `❌ <b>SALDO TIDAK MENCUKUPI!</b>\nKurang: <b>${formatKurang}</b>\nSilakan Top Up terlebih dahulu.`,
                    { parse_mode: 'HTML' }
                );
            }

            data.hari = hari;
            data.totalHarga = totalHarga;
            session.step = 'CONFIRM_RENEW';

            const pktLimit = (serverData.limit !== undefined && serverData.limit !== null) ? Number(serverData.limit) : 1;
            const pktQuotaNum = Number(serverData.quota || 0);
            const pktLimitLabel = pktLimit > 0 ? `${pktLimit} Device` : 'Unlimited';
            const pktQuotaLabel = pktQuotaNum > 0 ? `${pktQuotaNum} GB` : 'Unlimited';
            const rpTotal = new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0 }).format(totalHarga);
            const tagDiskon = isReseller ? ` <i>(👑 Diskon ${persen}%)</i>` : '';
            const aksiLabel = data.isExist ? 'Perpanjang Akun (Renew)' : 'Buat Ulang Akun (Recreate)';

            let rincian = `🧾 <b>𝐊𝐎𝐍𝐅𝐈𝐑𝐌𝐀𝐒𝐈 𝐑𝐄𝐍𝐄𝐖</b>\n`;
            rincian += `<blockquote>`;
            rincian += `├ 🔄 Aksi     : <b>${aksiLabel}</b>\n`;
            rincian += `├ ⚡ Layanan  : <b>${escapeHtml(type.toUpperCase())}</b>\n`;
            rincian += `├ 🌐 Server   : ${escapeHtml(serverData.nama)}\n`;
            rincian += `├ 👤 Username : <code>${escapeHtml(data.user)}</code>\n`;
            if (!data.isExist && type === 'ssh') {
                rincian += `├ 🔑 Password : <code>${escapeHtml(data.pass)}</code>\n`;
            }
            if (!data.isExist) {
                rincian += `├ 📱 Limit IP : ${pktLimitLabel}\n`;
                rincian += `├ 📊 Quota    : ${pktQuotaLabel}\n`;
            }
            rincian += `├ ⏳ Durasi   : +${hari} Hari\n`;
            rincian += `└ 💳 Total    : <b>Rp ${rpTotal}</b>${tagDiskon}`;
            rincian += `</blockquote>\n\n`;
            rincian += `<i>Pastikan data di atas sudah benar. Saldo akan otomatis terpotong setelah Anda melanjutkan.</i>`;

            const optsConfirm = {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [
                        [{ text: data.isExist ? 'Lanjut Perpanjang' : 'Lanjut Buat Ulang', callback_data: 'exec_renew', style: 'success' }],
                        [{ text: 'Batalkan', callback_data: 'cancel_renew', style: 'danger' }]
                    ]
                }
            };

            bot.sendMessage(chatId, rincian, optsConfirm);
        }
    });
};