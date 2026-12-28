const fs = require('fs');
const { readServers } = require('./server.js');
const { formatDetailAkun, escapeHtml } = require('./detailakun.js');
const { trialAccountCommand, runAccountAction } = require('./api.js');

const dbPath = './asset/users.json';
const CHANNEL_USERNAME = '@AcilTestimoni';
const VALID_TYPES = ['ssh', 'vmess', 'vless', 'trojan'];
const DEFAULT_TRIAL_MENIT = 30;
const DEFAULT_TRIAL_QUOTA_SSH_GB = 1;
const TRIAL_EXP_CHECK_MS = 60 * 1000; // Cek notif trial habis tiap 1 menit (tahan restart)

// Ubah ke true jika ingin menolak user lain mengambil trial SSH di server yg sama saat 'cilz' masih aktif
const BLOCK_ACTIVE_SSH_TRIAL = false;

function readDB() {
    if (!fs.existsSync(dbPath)) return {};
    return JSON.parse(fs.readFileSync(dbPath, 'utf8'));
}

function writeDB(data) {
    const tmpPath = `${dbPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, dbPath);
}

// Helper tanggal hari ini format YYYY-MM-DD (WIB)
function getTodayWIB() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());
}

// Cek apakah masih ada akun trial SSH aktif pada server tertentu (opsional untuk username tetap 'cilz')
function findActiveSshTrialOnServer(db, serverId) {
    const nowMs = Date.now();
    for (const userData of Object.values(db)) {
        if (!userData || !Array.isArray(userData.akun)) continue;
        for (const akun of userData.akun) {
            if (
                akun &&
                akun.is_trial === true &&
                String(akun.jenis || '').toUpperCase() === 'SSH' &&
                String(akun.server_id || '') === String(serverId) &&
                akun.trial_expires_at
            ) {
                const expMs = new Date(akun.trial_expires_at).getTime();
                if (Number.isFinite(expMs) && expMs > nowMs) {
                    return Math.ceil((expMs - nowMs) / 60000);
                }
            }
        }
    }
    return 0;
}

// Cegah spam klik ganda user & race condition eksekusi SSH di server yang sama
const trialLocks = new Set();
let isCheckingTrialExp = false;

module.exports = (bot, runRemoteBash) => {

    // ==========================================
    // CEK NOTIFIKASI TRIAL HABIS (PERSISTEN, TAHAN RESTART BOT)
    // ==========================================
    async function checkExpiredTrials() {
        if (isCheckingTrialExp) return;
        isCheckingTrialExp = true;

        try {
            const db = readDB();
            const nowMs = Date.now();
            const notifQueue = [];
            let adaPerubahan = false;

            Object.entries(db).forEach(([uid, userData]) => {
                if (!userData || !Array.isArray(userData.akun)) return;

                userData.akun.forEach((akun) => {
                    if (!akun || !akun.is_trial || akun.notif_trial_exp_sent || !akun.trial_expires_at) return;

                    const expMs = new Date(akun.trial_expires_at).getTime();
                    if (!Number.isFinite(expMs) || nowMs < expMs) return;

                    akun.notif_trial_exp_sent = true;
                    adaPerubahan = true;

                    const srvName = akun.server_nama
                        ? String(akun.server_nama).split('(')[0].trim()
                        : String(akun.server_id || '-');
                    const durasiLabel = akun.trial_menit ? `${akun.trial_menit} Menit` : (akun.expired || '30 Menit');

                    notifQueue.push({
                        uid,
                        text:
                            `<b>Masa Aktif Trial Berakhir</b>\n` +
                            `<blockquote>` +
                            `├ Username : <code>${escapeHtml(akun.username || '-')}</code>\n` +
                            `├ Layanan  : <b>${escapeHtml(String(akun.jenis || '-').toUpperCase())}</b>\n` +
                            `├ Server   : <b>${escapeHtml(srvName)}</b>\n` +
                            `└ Status   : <b>Expired (${escapeHtml(durasiLabel)})</b>` +
                            `</blockquote>\n\n` +
                            `Terima kasih telah mencoba layanan kami. Jika cocok dengan kecepatannya, Anda dapat langsung membuat akun reguler melalui tombol di bawah ini.`
                    });
                });
            });

            if (adaPerubahan) writeDB(db);

            for (const item of notifQueue) {
                await bot.sendMessage(item.uid, item.text, {
                    parse_mode: 'HTML',
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: 'Buat Akun Sekarang', callback_data: 'menu_create_main', style: 'success' }],
                            [{ text: 'Menu Utama', callback_data: 'cek_join_channel', style: 'primary' }]
                        ]
                    }
                }).catch(() => {});
                await new Promise((r) => setTimeout(r, 80));
            }
        } catch (err) {
            console.error('[ERR CEK TRIAL EXP]:', err.message || err);
        } finally {
            isCheckingTrialExp = false;
        }
    }

    setTimeout(checkExpiredTrials, 15 * 1000);
    setInterval(checkExpiredTrials, TRIAL_EXP_CHECK_MS);

    bot.on('callback_query', async (query) => {
        if (!query.message) return;

        const chatId = query.message.chat.id;
        const action = String(query.data || '');
        const messageId = query.message.message_id;

        // TANGKAP TOMBOL (Contoh: exec_trial_ssh_sg1)
        if (!action.startsWith('exec_trial_')) return;

        const parts = action.split('_');
        const type = (parts[2] || '').toLowerCase();
        const serverId = parts.slice(3).join('_');

        if (!VALID_TYPES.includes(type)) {
            return bot.answerCallbackQuery(query.id, { text: 'Jenis layanan trial tidak valid!', show_alert: true }).catch(() => {});
        }

        const daftarServer = readServers();
        const serverData = daftarServer.find((s) => String(s.id) === String(serverId));
        if (!serverData) {
            return bot.answerCallbackQuery(query.id, { text: 'Server tidak ditemukan!', show_alert: true }).catch(() => {});
        }

        const menitRaw = Number(serverData.trial_menit);
        const menit = Number.isFinite(menitRaw) && menitRaw >= 1 && menitRaw <= 1440
            ? Math.floor(menitRaw)
            : DEFAULT_TRIAL_MENIT;

        // 1. CEK LIMIT TRIAL HARIAN PER USER & PER SERVER
        const dbCheck = readDB();
        if (!dbCheck[chatId]) {
            return bot.answerCallbackQuery(query.id, { text: '❌ Anda belum terdaftar. Ketik /start.', show_alert: true }).catch(() => {});
        }

        const today = getTodayWIB();
        const lastTrialDate = dbCheck[chatId].trial_history?.[serverId];
        const buttonName = String(serverData.nama || serverId).split('(')[0].trim();

        if (lastTrialDate === today) {
            return bot.answerCallbackQuery(query.id, {
                text: `❌ Limit Trial Tercapai!\nAnda sudah mengambil trial di server ${buttonName} hari ini.\nSilakan coba lagi besok (00:00 WIB) atau pilih server lain.`,
                show_alert: true
            }).catch(() => {});
        }

        // Opsional: proteksi jika akun trial SSH 'cilz' masih aktif dipakai user lain
        if (BLOCK_ACTIVE_SSH_TRIAL && type === 'ssh') {
            const sisaMenit = findActiveSshTrialOnServer(dbCheck, serverId);
            if (sisaMenit > 0) {
                return bot.answerCallbackQuery(query.id, {
                    text: `⏳ Slot Trial SSH di ${buttonName} sedang dipakai user lain.\nSilakan coba lagi dalam ~${sisaMenit} menit atau pilih server lain.`,
                    show_alert: true
                }).catch(() => {});
            }
        }

        // Cegah double click per user & race condition pembuatan user 'cilz' di server yang sama
        const userLockKey = `u_${chatId}_${serverId}`;
        const sshServerLockKey = type === 'ssh' ? `ssh_srv_${serverId}` : null;

        if (trialLocks.has(userLockKey) || (sshServerLockKey && trialLocks.has(sshServerLockKey))) {
            return bot.answerCallbackQuery(query.id, { text: '⏳ Sedang memproses trial, mohon tunggu sebentar...', show_alert: true }).catch(() => {});
        }

        trialLocks.add(userLockKey);
        if (sshServerLockKey) trialLocks.add(sshServerLockKey);

        bot.answerCallbackQuery(query.id).catch(() => {});

        bot.editMessageText(
            `⏳ <i>Membuat akun Trial ${escapeHtml(type.toUpperCase())} di server ${escapeHtml(buttonName)} (${menit} Menit)...</i>`,
            {
                chat_id: chatId,
                message_id: messageId,
                parse_mode: 'HTML'
            }
        ).catch(() => {});

        // Buat akun trial lewat acil-api autoscript (POST /api/v1/trial/{protokol})
        const trialQuotaRaw = serverData.trial_quota;
        const trialQuota = (trialQuotaRaw !== undefined && trialQuotaRaw !== null && Number.isFinite(Number(trialQuotaRaw)) && Number(trialQuotaRaw) >= 0)
            ? Math.floor(Number(trialQuotaRaw))
            : (type === 'ssh' ? DEFAULT_TRIAL_QUOTA_SSH_GB : undefined);
        const command = trialAccountCommand(type, { minutes: menit, quota_gb: trialQuota });

        try {
            const hasil = await runAccountAction(runRemoteBash, serverData, 'POST',
                `/api/v1/trial/${type}`,
                { minutes: Number(menit), ...(trialQuota !== undefined ? { quota_gb: trialQuota } : {}) },
                command);

            if (hasil && hasil.status === true && hasil.data) {
                const nowDate = new Date();
                const expDate = new Date(nowDate.getTime() + menit * 60 * 1000);

                const db = readDB();
                if (db[chatId]) {
                    if (!db[chatId].trial_history || typeof db[chatId].trial_history !== 'object') {
                        db[chatId].trial_history = {};
                    }
                    if (!Array.isArray(db[chatId].akun)) {
                        db[chatId].akun = [];
                    }

                    db[chatId].trial_history[serverId] = today;

                    db[chatId].akun.push({
                        jenis: type.toUpperCase(),
                        username: hasil.data.username,
                        server_id: serverData.id,
                        server_nama: serverData.nama,
                        expired: hasil.data.expired || `${menit} Menit`,
                        dibuat_pada: nowDate.toISOString(),
                        trial_menit: menit,
                        trial_expires_at: expDate.toISOString(),
                        notif_trial_exp_sent: false,
                        is_trial: true,
                        detail: hasil.data
                    });
                    writeDB(db);
                }

                // Panggil format dari detailakun.js (sisaSaldo = null, isTrial = true)
                const pesan = formatDetailAkun(type, serverData, hasil.data, null, true);

                bot.editMessageText(pesan, {
                    chat_id: chatId,
                    message_id: messageId,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    reply_markup: {
                        inline_keyboard: [[{ text: '🔙 KEMBALI KE MENU', callback_data: 'cek_join_channel' }]]
                    }
                }).catch(() => {});

                const rawUser = String(
                    query.from.username || db[chatId]?.username || query.from.first_name || `User ${String(chatId).slice(-4)}`
                ).replace(/[<>&]/g, '');
                const displayUser = rawUser.includes(' ') ? rawUser : `@${rawUser}`;
                const waktuWIB = new Date().toLocaleString('id-ID', {
                    timeZone: 'Asia/Jakarta',
                    dateStyle: 'short',
                    timeStyle: 'short'
                }) + ' WIB';

                const notifChannel =
                    `<b>Akun Trial Berhasil Dibuat</b>\n` +
                    `<blockquote>` +
                    `├ User    : ${displayUser}\n` +
                    `├ Layanan : <b>${escapeHtml(type.toUpperCase())}</b>\n` +
                    `├ Server  : <b>${escapeHtml(buttonName)}</b>\n` +
                    `├ Durasi  : ${menit} Menit (Gratis)\n` +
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
                    message_id: messageId,
                    parse_mode: 'HTML'
                }).catch(() => {});
            }
        } catch (error) {
            bot.editMessageText(`❌ <b>Error Sistem:</b>\n<code>${escapeHtml(error?.message || error)}</code>`, {
                chat_id: chatId,
                message_id: messageId,
                parse_mode: 'HTML'
            }).catch(() => {});
        } finally {
            trialLocks.delete(userLockKey);
            if (sshServerLockKey) trialLocks.delete(sshServerLockKey);
        }
    });

};
