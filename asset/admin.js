const fs = require('fs');
const path = require('path');
const { readServers, writeServers } = require('./server.js');
const { getDiskonPersen, setDiskonPersen } = require('./diskon.js');
const { hasApi, callApi } = require('./api.js');

// ==========================================
// DAFTAR ID ADMIN (KUNCI KEAMANAN)
// ==========================================
const ADMIN_IDS = String(process.env.ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);

const dbPath = './asset/users.json';
const topupStatusPath = path.resolve('./asset/topup_status.json');

function isTopupMaintenance() {
    try {
        if (!fs.existsSync(topupStatusPath)) return false;
        const data = JSON.parse(fs.readFileSync(topupStatusPath, 'utf8'));
        return Boolean(data && data.maintenance);
    } catch {
        return false;
    }
}

function setTopupMaintenance(enabled) {
    const dir = path.dirname(topupStatusPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${topupStatusPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify({
        maintenance: Boolean(enabled),
        updated_at: new Date().toISOString()
    }, null, 2), 'utf8');
    fs.renameSync(tmpPath, topupStatusPath);
}

function readDB() {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(dbPath)) fs.writeFileSync(dbPath, JSON.stringify({}, null, 2), 'utf8');
    try {
        return JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    } catch {
        return {};
    }
}

function writeDB(data) {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${dbPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, dbPath);
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function isAdmin(uid) {
    return ADMIN_IDS.some((id) => String(id) === String(uid));
}

function rpFormat(num) {
    const n = Number(num || 0);
    if (!Number.isFinite(n)) return '0';
    return new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0 }).format(n);
}

function formatLimitLabel(val) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return 'Unlimited';
    return `${n} IP`;
}

function formatQuotaLabel(val) {
    const n = Number(val || 0);
    if (!Number.isFinite(n) || n <= 0) return 'Unlimited';
    return `${n} GB`;
}

function formatDateWIB(dateInput) {
    const d = new Date(dateInput);
    if (isNaN(d.getTime())) return String(dateInput || '-');
    return d.toLocaleDateString('id-ID', {
        timeZone: 'Asia/Jakarta',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
    });
}

const adminSessions = {};
let isBroadcasting = false;

// Template Promote VPN + Quote HTML + #WTS + Tombol Berwarna (Bot API style)
const PROMOTE_TEXT = `<blockquote><b>⟦ 𝘾𝙄𝙇𝙕 𝙊𝙍𝘿𝙀𝙍 ⟧</b>
ᴠᴘɴ ᴛᴜɴɴᴇʟɪɴɢ ᴀᴜᴛᴏ ᴏʀᴅᴇʀ
╭─ ✦ 𝗜𝗡𝗙𝗢 ✦
│ ʙᴏᴛ ᴀᴜᴛᴏ ᴏʀᴅᴇʀ ᴠᴘɴ ᴘʀᴇᴍɪᴜᴍ
│ ᴄᴇᴘᴀᴛ • ᴏᴛᴏᴍᴀᴛɪs • 24/7 ᴏɴʟɪɴᴇ
╰──────────────
╭─ ✦ 𝗟𝗔𝗬𝗔𝗡𝗔𝗡 ✦
│ ✧ ssʜ ᴡs &amp; ᴏᴘᴇɴᴠᴘɴ
│ ✧ ᴠᴍᴇss • ᴠʟᴇss • ᴛʀᴏᴊᴀɴ
│ ✧ sᴇʀᴠᴇʀ ɪᴅ &amp; sɢ sᴛᴀʙɪʟ
│ ✧ ᴀᴜᴛᴏ ᴛʀɪᴀʟ &amp; ʀᴇɴᴇᴡ
╰──────────────
╭─ ✦ 𝗢𝗥𝗗𝗘𝗥 ✦
│ ⚡ sᴄᴀɴ ǫʀɪs • ᴘᴀʏ • ᴅᴏɴᴇ
│ ⚡ ɪɴsᴛᴀɴ • ᴀᴜᴛᴏ • ɴᴏ ᴀᴅᴍɪɴ
╰──────────────
➤ ᴋʟɪᴋ ᴛᴏᴍʙᴏʟ ᴅɪ ʙᴀᴡᴀʜ ᴜɴᴛᴜᴋ ᴍᴜʟᴀɪ</blockquote>

#WTS`;

const PROMOTE_OPTS = {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: {
        inline_keyboard: [
            [
                { text: '🌀 ʙᴏᴛ ᴏʀᴅᴇʀ', url: 'https://t.me/ZivpnCilz_bot', style: 'primary' }, // Biru
                { text: '🌐 ᴡᴇʙsɪᴛᴇ', url: 'https://www.acilshop.my.id', style: 'success' }    // Hijau
            ],
            [
                { text: '👤 ᴀᴅᴍɪɴ', url: 'https://t.me/AcilOffcial', style: 'danger' }         // Merah
            ]
        ]
    }
};

// Helper untuk menampilkan Panel Admin Utama
function getMainAdminMenu() {
    const topupMaint = isTopupMaintenance();
    return {
        text: `👨‍💻 <b>𝐏𝐀𝐍𝐄𝐋 𝐀𝐃𝐌𝐈𝐍 𝐔𝐓𝐀𝐌𝐀</b>\n\n<i>Selamat datang, Bos! Silakan pilih menu manajemen di bawah ini:</i>`,
        opts: {
            parse_mode: 'HTML',
            reply_markup: {
                                inline_keyboard: [
                    [{ text: '👥 Kelola User (Saldo / Reseller / Ban)', callback_data: 'admin_list_user_0' }],
                    [{ text: '⚙️ Kelola Server (Tambah / Edit / Stok)', callback_data: 'admin_server_menu' }],
                    [{ text: `🏷️ Diskon Reseller (${getDiskonPersen()}%)`, callback_data: 'admin_set_diskon' }],
                    [{
                        text: topupMaint ? '🔓 Buka Akses Top Up (Maintenance)' : '🔒 Tutup Akses Top Up (Aktif)',
                        callback_data: 'admin_toggle_topup',
                        style: topupMaint ? 'danger' : 'success'
                    }],
                    [{ text: '📢 Broadcast User', callback_data: 'admin_broadcast_menu' }],
                    [{ text: '📣 Teks Promote', callback_data: 'admin_promote_menu', style: 'primary' }],
                    [
                        { text: '💾 Backup Manual', callback_data: 'admin_backup_now' },
                        { text: '♻️ Restore Data', callback_data: 'admin_restore' }
                    ]
                ]
            }
        }
    };
}

// Helper untuk menampilkan Detail & Tombol Aksi User
function getUserDetailMenu(uid, u) {
    const userId = String(u.id || uid);
    const formatSaldo = rpFormat(u.saldo || 0);
    const totalAkun = Array.isArray(u.akun) ? u.akun.length : 0;

    let statusReseller = 'Biasa';
    if (u.is_reseller) {
        const exp = u.reseller_expired ? formatDateWIB(u.reseller_expired) : 'Selamanya';
        statusReseller = `👑 Reseller (s/d ${exp})`;
    }

    const statusAkun = u.is_banned ? '🚫 Diblokir (Banned)' : '🟢 Aktif';
    const unameDisp = u.username ? `@${escapeHtml(u.username)}` : '-';

    const text =
        `👤 <b>𝐃𝐄𝐓𝐀𝐈𝐋 𝐔𝐒𝐄𝐑</b>\n\n` +
        `├ 𝐈𝐃       : <code>${escapeHtml(userId)}</code>\n` +
        `├ 𝐔𝐬𝐞𝐫𝐧𝐚𝐦𝐞 : ${unameDisp}\n` +
        `├ 𝐒𝐚𝐥𝐝𝐨    : <code>Rp ${formatSaldo}</code>\n` +
        `├ 𝐓𝐨𝐭𝐚𝐥 𝐕𝐏𝐍: <b>${totalAkun} Akun</b>\n` +
        `├ 𝐑𝐨𝐥𝐞     : <b>${escapeHtml(statusReseller)}</b>\n` +
        `└ 𝐒𝐭𝐚𝐭𝐮𝐬   : <b>${statusAkun}</b>\n\n` +
        `<i>Pilih tindakan untuk user ini:</i>`;

    const btnReseller = u.is_reseller
        ? { text: '❌ Cabut Reseller', callback_data: `adm_u_delres_${userId}` }
        : { text: '👑 Jadikan Reseller', callback_data: `adm_u_setres_${userId}` };

    const btnBan = u.is_banned
        ? { text: '✅ Unban User', callback_data: `adm_u_ban_${userId}` }
        : { text: '🚫 Ban User', callback_data: `adm_u_ban_${userId}` };

    const opts = {
        parse_mode: 'HTML',
        reply_markup: {
            inline_keyboard: [
                [
                    { text: '➕ Tambah Saldo', callback_data: `adm_u_addsaldo_${userId}` },
                    { text: '➖ Kurang Saldo', callback_data: `adm_u_minsaldo_${userId}` }
                ],
                [btnReseller, btnBan],
                [{ text: '↩️ Kembali ke Daftar User', callback_data: 'admin_list_user_0' }]
            ]
        }
    };

    return { text, opts };
}

function getServerEditView(srv, hasRemoteTest = false) {
    const rpHari = rpFormat(srv.harga_per_hari);
    const rpBulan = rpFormat(Number(srv.harga_per_hari || 0) * 30);

    const text =
        `✏️ <b>𝐄𝐃𝐈𝐓 𝐒𝐄𝐑𝐕𝐄𝐑</b>\n\n` +
        `🌐 <b>${escapeHtml(srv.nama)}</b>\n` +
        `├ ${srv.api_url ? '𝐀𝐏𝐈 𝐔𝐑𝐋' : '𝐇𝐨𝐬𝐭'}        : <code>${escapeHtml(srv.api_url || `${srv.host}:${srv.port || 22}`)}</code>\n` +
        `├ 𝐒𝐭𝐨𝐤 𝐌𝐚𝐱    : <b>${escapeHtml(srv.stok_max)} Akun</b>\n` +
        `├ 𝐋𝐢𝐦𝐢𝐭 𝐈𝐏    : <b>${formatLimitLabel(srv.limit)}</b>\n` +
        `├ 𝐐𝐮𝐨𝐭𝐚 𝐆𝐁    : <b>${formatQuotaLabel(srv.quota)}</b>\n` +
        `├ 𝐇𝐚𝐫𝐠𝐚/𝐇𝐚𝐫𝐢  : <code>Rp ${rpHari}</code>\n` +
        `└ 𝐇𝐚𝐫𝐠𝐚/𝟑𝟎𝐇𝐫  : <code>Rp ${rpBulan}</code>\n\n` +
        `<i>Pilih bagian yang ingin diubah:</i>`;

    const kb = [
        [{ text: '📦 Ubah Batas Stok', callback_data: `adm_edstok_${srv.id}` }],
        [
            { text: '📱 Ubah Limit IP', callback_data: `adm_edlim_${srv.id}` },
            { text: '📊 Ubah Quota GB', callback_data: `adm_edquo_${srv.id}` }
        ],
        [
            { text: '💵 Ubah Harga/Hari', callback_data: `adm_edhrg_${srv.id}` },
            { text: '🗓️ Ubah Harga/Bulan', callback_data: `adm_edbln_${srv.id}` }
        ]
    ];

    if (hasRemoteTest) {
        kb.push([{ text: '🔑 Ubah API Token', callback_data: `adm_edtok_${srv.id}` }]);
        kb.push([{ text: '🔌 Test Koneksi API', callback_data: `adm_testsrv_${srv.id}` }]);
    }
    kb.push([{ text: '↩️ Kembali ke Daftar Server', callback_data: 'admin_edit_srv_list' }]);

    return {
        text,
        opts: { parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }
    };
}

module.exports = (bot, runRemoteBash = null) => {

    // /update (admin): tarik kode terbaru dari GitHub lalu restart bot
    bot.onText(/\/update/, async (msg) => {
        const chatId = msg.chat.id;
        if (!isAdmin(chatId)) return;
        const { exec } = require('child_process');
        const path = require('path');
        const dir = path.resolve(__dirname, '..');
        bot.sendMessage(chatId, '⏳ Mengupdate bot dari GitHub...').catch(() => {});
        exec('git pull --ff-only && npm install --omit=dev', { cwd: dir, timeout: 300000 }, (err, stdout, stderr) => {
            if (err) {
                return bot.sendMessage(chatId, `❌ Update gagal:\n<code>${escapeHtml(String(stderr || err.message).slice(-800))}</code>`, { parse_mode: 'HTML' }).catch(() => {});
            }
            const upToDate = /Already up to date/.test(stdout);
            bot.sendMessage(chatId, upToDate
                ? '✅ Bot sudah versi terbaru, tidak ada perubahan.'
                : `✅ Update berhasil, bot restart sekarang.\n<code>${escapeHtml(stdout.slice(-500))}</code>`, { parse_mode: 'HTML' }).catch(() => {});
            if (!upToDate) setTimeout(() => process.exit(0), 1500); // systemd Restart=on-failure menyalakan lagi
        });
    });


    // Tangkap /cancel dari index.js
    bot.on('cancel_input', (chatId, status) => {
        if (adminSessions[chatId]) {
            delete adminSessions[chatId];
            status.cancelled = true;
        }
    });

    // ==========================================
    // 1. COMMAND /admin (HANYA BISA DIAKSES ADMIN)
    // ==========================================
    bot.onText(/^\/admin(?:@\w+)?$/i, (msg) => {
        const chatId = msg.chat.id;
        if (!isAdmin(chatId)) {
            return bot.sendMessage(chatId, '❌ <b>Akses Ditolak!</b> Anda bukan Admin.', { parse_mode: 'HTML' }).catch(() => {});
        }

        const menu = getMainAdminMenu();
        bot.sendMessage(chatId, menu.text, menu.opts).catch(() => {});
    });

    // ==========================================
    // 2. TANGKAP KLIK MENU ADMIN
    // ==========================================
    bot.on('callback_query', async (query) => {
        if (!query.message) return;

        const chatId = query.message.chat.id;
        const msgId = query.message.message_id;
        const action = String(query.data || '');

        if (!action.startsWith('admin_') && !action.startsWith('adm_')) return;

        if (!isAdmin(chatId)) {
            return bot.answerCallbackQuery(query.id, { text: 'Akses Ditolak!', show_alert: true }).catch(() => {});
        }

        // KEMBALI KE PANEL ADMIN UTAMA
        if (action === 'admin_main') {
            const menu = getMainAdminMenu();
            bot.editMessageText(menu.text, { chat_id: chatId, message_id: msgId, ...menu.opts }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // ----------------------------------------
        // FITUR: TUTUP / BUKA AKSES TOP UP OTOMATIS (MAINTENANCE)
        // ----------------------------------------
        if (action === 'admin_toggle_topup') {
            const nextState = !isTopupMaintenance();
            setTopupMaintenance(nextState);
            const menu = getMainAdminMenu();
            bot.editMessageText(menu.text, { chat_id: chatId, message_id: msgId, ...menu.opts }).catch(() => {});
            return bot.answerCallbackQuery(query.id, {
                text: nextState
                    ? '🔒 Akses Top Up Otomatis ditutup (Maintenance) untuk user selain admin.'
                    : '🔓 Akses Top Up Otomatis dibuka kembali untuk semua user.',
                show_alert: true
            }).catch(() => {});
        }

        // ----------------------------------------
        // FITUR: DAFTAR USER (DENGAN BUTTON & PAGINATION)
        // ----------------------------------------
        if (action.startsWith('admin_list_user_')) {
            const rawPage = parseInt(action.replace('admin_list_user_', ''), 10);
            const db = readDB();
            const users = Object.entries(db).map(([uid, u]) => ({ ...(u || {}), id: String(u?.id || uid) }));

            if (users.length === 0) {
                bot.answerCallbackQuery(query.id).catch(() => {});
                return bot.sendMessage(chatId, '❌ Belum ada user yang terdaftar di database.').catch(() => {});
            }

            const perPage = 10;
            const totalPages = Math.max(1, Math.ceil(users.length / perPage));
            const page = Math.min(Math.max(0, Number.isInteger(rawPage) ? rawPage : 0), totalPages - 1);
            const start = page * perPage;
            const pageUsers = users.slice(start, start + perPage);

            const keyboard = [];
            pageUsers.forEach((u) => {
                const icon = u.is_banned ? '🚫' : (u.is_reseller ? '👑' : '👤');
                const sld = rpFormat(u.saldo || 0);
                const uname = u.username ? `@${u.username}` : `ID:${u.id}`;
                keyboard.push([{ text: `${icon} ${uname} • Rp ${sld}`, callback_data: `adm_usr_${u.id}` }]);
            });

            const navRow = [];
            if (page > 0) navRow.push({ text: '⬅️ Sebelumnya', callback_data: `admin_list_user_${page - 1}` });
            if (page < totalPages - 1) navRow.push({ text: 'Selanjutnya ➡️', callback_data: `admin_list_user_${page + 1}` });
            if (navRow.length > 0) keyboard.push(navRow);

            keyboard.push([{ text: '↩️ Kembali ke Panel Admin', callback_data: 'admin_main' }]);

            const textList =
                `👥 <b>𝐃𝐀𝐅𝐓𝐀𝐑 𝐔𝐒𝐄𝐑</b> (Hal ${page + 1}/${totalPages})\n` +
                `Total: <b>${users.length} Pengguna</b>\n\n` +
                `<i>Keterangan: 👑 Reseller | 🚫 Banned | 👤 Member</i>\n` +
                `<i>Klik salah satu user di bawah untuk mengelola saldo, reseller, atau ban:</i>`;

            bot.editMessageText(textList, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: keyboard }
            }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // DETAIL USER TERTENTU
        if (action.startsWith('adm_usr_')) {
            const targetId = action.replace('adm_usr_', '');
            const db = readDB();
            const u = db[targetId];
            if (!u) {
                return bot.answerCallbackQuery(query.id, { text: 'User tidak ditemukan!', show_alert: true }).catch(() => {});
            }

            const detail = getUserDetailMenu(targetId, u);
            bot.editMessageText(detail.text, { chat_id: chatId, message_id: msgId, ...detail.opts }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // AKSI USER: TAMBAH / KURANG SALDO
        if (action.startsWith('adm_u_addsaldo_') || action.startsWith('adm_u_minsaldo_')) {
            const isAdd = action.startsWith('adm_u_addsaldo_');
            const targetId = action.replace(isAdd ? 'adm_u_addsaldo_' : 'adm_u_minsaldo_', '');
            const actionType = isAdd ? 'TAMBAH' : 'KURANGI';
            const db = readDB();
            const u = db[targetId];
            if (!u) {
                return bot.answerCallbackQuery(query.id, { text: 'User tidak ditemukan!', show_alert: true }).catch(() => {});
            }

            adminSessions[chatId] = { step: 'USER_SALDO', actionType, targetId };
            const formatSaldo = rpFormat(u.saldo || 0);
            const unameDisp = u.username ? `@${escapeHtml(u.username)}` : '-';
            bot.sendMessage(
                chatId,
                `<b>[ ${actionType} SALDO ]</b>\n\n👤 User: ${unameDisp} (<code>${escapeHtml(targetId)}</code>)\n💰 Saldo Saat Ini: <code>Rp ${formatSaldo}</code>\n\nSilakan ketik <b>Nominal Saldo</b> (contoh: <code>15000</code>):\n<i>Ketik /cancel untuk batal.</i>`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // AKSI USER: JADIKAN RESELLER
        if (action.startsWith('adm_u_setres_')) {
            const targetId = action.replace('adm_u_setres_', '');
            const db = readDB();
            const u = db[targetId];
            if (!u) {
                return bot.answerCallbackQuery(query.id, { text: 'User tidak ditemukan!', show_alert: true }).catch(() => {});
            }

            adminSessions[chatId] = { step: 'SET_RESELLER_2', targetId };
            const unameDisp = u.username ? `@${escapeHtml(u.username)}` : '-';
            bot.sendMessage(
                chatId,
                `<b>[ 👑 JADIKAN RESELLER ]</b>\n\n👤 User: ${unameDisp} (<code>${escapeHtml(targetId)}</code>)\n\nSilakan ketik <b>Berapa Hari</b> user ini menjadi Reseller (contoh: <code>30</code>):\n<i>Ketik /cancel untuk batal.</i>`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // AKSI USER: CABUT RESELLER (LANGSUNG EKSEKUSI)
        if (action.startsWith('adm_u_delres_')) {
            const targetId = action.replace('adm_u_delres_', '');
            const db = readDB();
            if (!db[targetId]) {
                return bot.answerCallbackQuery(query.id, { text: 'User tidak ditemukan!', show_alert: true }).catch(() => {});
            }

            db[targetId].is_reseller = false;
            db[targetId].reseller_expired = null;
            writeDB(db);

            bot.sendMessage(
                targetId,
                `⚠️ <b>INFORMASI</b>\nStatus Reseller Anda telah dicabut oleh Admin.`,
                { parse_mode: 'HTML' }
            ).catch(() => {});

            const detail = getUserDetailMenu(targetId, db[targetId]);
            bot.editMessageText(detail.text, { chat_id: chatId, message_id: msgId, ...detail.opts }).catch(() => {});
            return bot.answerCallbackQuery(query.id, { text: '✅ Status Reseller dicabut!', show_alert: true }).catch(() => {});
        }

        // AKSI USER: BAN / UNBAN (DILINDUNGI AGAR ADMIN TIDAK BAN DIRI SENDIRI)
        if (action.startsWith('adm_u_ban_')) {
            const targetId = action.replace('adm_u_ban_', '');
            if (isAdmin(targetId)) {
                return bot.answerCallbackQuery(query.id, { text: '❌ Tidak dapat memblokir akun Admin!', show_alert: true }).catch(() => {});
            }

            const db = readDB();
            if (!db[targetId]) {
                return bot.answerCallbackQuery(query.id, { text: 'User tidak ditemukan!', show_alert: true }).catch(() => {});
            }

            db[targetId].is_banned = !db[targetId].is_banned;
            writeDB(db);

            if (db[targetId].is_banned) {
                bot.sendMessage(
                    targetId,
                    `🚫 <b>AKUN DIBLOKIR!</b>\nAnda telah diblokir oleh Admin dan tidak dapat menggunakan layanan bot ini.`,
                    { parse_mode: 'HTML' }
                ).catch(() => {});
            } else {
                bot.sendMessage(
                    targetId,
                    `🎉 <b>BLOKIR DIBUKA!</b>\nAdmin telah membuka blokir Anda. Anda dapat kembali menggunakan bot ini.`,
                    { parse_mode: 'HTML' }
                ).catch(() => {});
            }

            const detail = getUserDetailMenu(targetId, db[targetId]);
            bot.editMessageText(detail.text, { chat_id: chatId, message_id: msgId, ...detail.opts }).catch(() => {});
            return bot.answerCallbackQuery(query.id, {
                text: db[targetId].is_banned ? '🚫 User berhasil di-BAN!' : '✅ User berhasil di-UNBAN!',
                show_alert: true
            }).catch(() => {});
        }

        // ----------------------------------------
        // FITUR: KELOLA SERVER
        // ----------------------------------------
        if (action === 'admin_server_menu') {
            const optSrv = {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '➕ Tambah Server Baru', callback_data: 'admin_add_srv' }],
                        [{ text: '✏️ Edit Server (Stok / Limit / Quota / Harga)', callback_data: 'admin_edit_srv_list' }],
                        [{ text: '🗑️ Hapus Server', callback_data: 'admin_del_srv_list' }],
                        [{ text: '↩️ Kembali ke Panel Admin', callback_data: 'admin_main' }]
                    ]
                }
            };
            bot.editMessageText(`<b>[ ⚙️ KELOLA SERVER VPN ]</b>\n\nSilakan pilih tindakan:`, {
                chat_id: chatId,
                message_id: msgId,
                ...optSrv
            }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        if (action === 'admin_add_srv') {
            adminSessions[chatId] = { step: 'ADD_SRV_NAMA', data: {} };
            bot.sendMessage(chatId,
                `<b>[ ➕ TAMBAH SERVER BARU ]</b>\n\n` +
                `Saya pandu satu-satu, tinggal jawab tiap pertanyaan.\n` +
                `Siapkan dulu dari VPS server VPN kamu, jalankan:\n` +
                `<code>acil-api install-service</code>\n<code>acil-api expose</code>\n` +
                `Nanti keluar <b>api_url</b> dan <b>api_token</b>, itu yang akan ditanyakan.\n\n` +
                `<b>[1/7] Nama server</b> yang tampil ke pembeli?\nContoh: <code>🇸🇬 SG Premium</code>\n\n<i>Ketik /cancel untuk batal.</i>`,
                { parse_mode: 'HTML' }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // DAFTAR SERVER UNTUK DIEDIT
        if (action === 'admin_edit_srv_list') {
            const srvs = readServers() || [];
            if (srvs.length === 0) {
                return bot.answerCallbackQuery(query.id, { text: 'Belum ada server!', show_alert: true }).catch(() => {});
            }

            const kb = srvs.map((s) => ([{
                text: `✏️ ${s.nama} (Rp ${rpFormat(s.harga_per_hari)}/Hr • Stok: ${s.stok_max})`,
                callback_data: `adm_edsrv_${s.id}`
            }]));
            kb.push([{ text: '↩️ Kembali', callback_data: 'admin_server_menu' }]);

            bot.editMessageText(`<b>[ ✏️ EDIT SERVER ]</b>\n\nPilih server yang ingin diubah pengaturannya:`, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: kb }
            }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // DETAIL EDIT SERVER
        if (action.startsWith('adm_edsrv_')) {
            const sId = action.replace('adm_edsrv_', '');
            const srv = (readServers() || []).find((s) => String(s.id) === String(sId));
            if (!srv) {
                return bot.answerCallbackQuery(query.id, { text: 'Server tidak ditemukan!', show_alert: true }).catch(() => {});
            }

            const view = getServerEditView(srv, typeof runRemoteBash === 'function');
            bot.editMessageText(view.text, { chat_id: chatId, message_id: msgId, ...view.opts }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // TEST KONEKSI SSH SERVER LANGSUNG DARI BOT
        if (action.startsWith('adm_testsrv_')) {
            if (typeof runRemoteBash !== 'function') {
                return bot.answerCallbackQuery(query.id, { text: 'Fungsi SSH belum tersedia.', show_alert: true }).catch(() => {});
            }
            const sId = action.replace('adm_testsrv_', '');
            const srv = (readServers() || []).find((s) => String(s.id) === String(sId));
            if (!srv) {
                return bot.answerCallbackQuery(query.id, { text: 'Server tidak ditemukan!', show_alert: true }).catch(() => {});
            }

            bot.answerCallbackQuery(query.id, { text: `Menguji koneksi ke ${srv.host || srv.api_url}...` }).catch(() => {});
            const t0 = Date.now();
            try {
                const res = hasApi(srv)
                    ? await callApi(srv, 'GET', '/api/v1/status').then((r) => ({ status: r.status, host: r.data?.hostname || '-', uptime: 'via API tanpa SSH' }))
                    : await runRemoteBash(`printf '{"status":true,"host":"%s","uptime":"%s"}\\n' "$(hostname)" "$(uptime -p | sed 's/^up //')"`, srv, 15000);
                const ms = Date.now() - t0;
                if (res && res.status === true) {
                    bot.sendMessage(
                        chatId,
                        `✅ <b>KONEKSI BERHASIL</b>\n\n🌐 Server : <b>${escapeHtml(srv.nama)}</b>\n🖥️ Host   : <code>${escapeHtml(srv.host)}</code>\n⏱️ Respon : <code>${ms} ms</code>\n📡 Uptime : <i>${escapeHtml(res.uptime || '-')}</i>`,
                        { parse_mode: 'HTML' }
                    ).catch(() => {});
                } else {
                    bot.sendMessage(
                        chatId,
                        `⚠️ <b>SSH Terhubung, respon tidak standar:</b>\n<code>${escapeHtml(res?.raw || JSON.stringify(res))}</code>`,
                        { parse_mode: 'HTML' }
                    ).catch(() => {});
                }
            } catch (err) {
                bot.sendMessage(
                    chatId,
                    `❌ <b>KONEKSI GAGAL (${escapeHtml(srv.nama)})</b>\n<code>${escapeHtml(err?.message || err)}</code>`,
                    { parse_mode: 'HTML' }
                ).catch(() => {});
            }
            return;
        }

        if (action.startsWith('adm_edstok_')) {
            const sId = action.replace('adm_edstok_', '');
            adminSessions[chatId] = { step: 'EDIT_STOK', server_id: sId };
            bot.sendMessage(chatId, `📦 Silakan ketik angka <b>Batas Maksimal Stok</b> yang baru:\n<i>Ketik /cancel untuk batal.</i>`, { parse_mode: 'HTML' }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        if (action.startsWith('adm_edlim_')) {
            const sId = action.replace('adm_edlim_', '');
            adminSessions[chatId] = { step: 'EDIT_LIMIT_IP', server_id: sId };
            bot.sendMessage(chatId, `📱 Silakan ketik angka <b>Limit IP</b> yang baru (<code>0</code> = Unlimited):\n<i>Ketik /cancel untuk batal.</i>`, { parse_mode: 'HTML' }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        if (action.startsWith('adm_edquo_')) {
            const sId = action.replace('adm_edquo_', '');
            adminSessions[chatId] = { step: 'EDIT_QUOTA_GB', server_id: sId };
            bot.sendMessage(chatId, `📊 Silakan ketik angka <b>Quota GB</b> yang baru (<code>0</code> = Unlimited, berlaku untuk SSH &amp; Xray):\n<i>Ketik /cancel untuk batal.</i>`, { parse_mode: 'HTML' }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        if (action.startsWith('adm_edhrg_')) {
            const sId = action.replace('adm_edhrg_', '');
            adminSessions[chatId] = { step: 'EDIT_HARGA_HARI', server_id: sId };
            bot.sendMessage(chatId, `💵 Silakan ketik <b>Harga per Hari</b> yang baru (contoh: <code>300</code>):\n<i>Harga per bulan (30 hari) akan otomatis menyesuaikan. Ketik /cancel untuk batal.</i>`, { parse_mode: 'HTML' }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        if (action.startsWith('adm_edbln_')) {
            const sId = action.replace('adm_edbln_', '');
            adminSessions[chatId] = { step: 'EDIT_HARGA_BULAN', server_id: sId };
            bot.sendMessage(chatId, `🗓️ Silakan ketik <b>Harga per Bulan (30 Hari)</b> yang baru (contoh: <code>9000</code>):\n<i>Sistem akan otomatis membaginya ke tarif per hari. Ketik /cancel untuk batal.</i>`, { parse_mode: 'HTML' }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        if (action.startsWith('adm_edtok_')) {
            const sId = action.replace('adm_edtok_', '');
            adminSessions[chatId] = { step: 'EDIT_API_TOKEN', server_id: sId };
            bot.sendMessage(chatId, `🔑 Tempel <b>api_token baru</b> dari hasil <code>acil-api expose</code> di VPS server itu:\n<i>Ketik /cancel untuk batal.</i>`, { parse_mode: 'HTML' }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // DAFTAR SERVER UNTUK DIHAPUS
        if (action === 'admin_del_srv_list') {
            const srvs = readServers() || [];
            if (srvs.length === 0) {
                return bot.answerCallbackQuery(query.id, { text: 'Belum ada server!', show_alert: true }).catch(() => {});
            }

            const kb = srvs.map((s) => ([{ text: `🗑️ ${s.nama}`, callback_data: `adm_delsrv_${s.id}` }]));
            kb.push([{ text: '↩️ Kembali', callback_data: 'admin_server_menu' }]);

            bot.editMessageText(`<b>[ 🗑️ HAPUS SERVER ]</b>\n\nPilih server yang ingin <b>dihapus permanen</b> dari bot:`, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: kb }
            }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // KONFIRMASI HAPUS SERVER
        if (action.startsWith('adm_delsrv_')) {
            const sId = action.replace('adm_delsrv_', '');
            const srv = (readServers() || []).find((s) => String(s.id) === String(sId));
            if (!srv) {
                return bot.answerCallbackQuery(query.id, { text: 'Server tidak ditemukan!', show_alert: true }).catch(() => {});
            }

            bot.editMessageText(
                `⚠️ <b>KONFIRMASI HAPUS SERVER</b>\n\nApakah Anda yakin ingin menghapus server <b>${escapeHtml(srv.nama)}</b> (<code>${escapeHtml(srv.host)}</code>)?\n<i>Tindakan ini tidak dapat dibatalkan.</i>`,
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'HTML',
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: '✅ Ya, Hapus Server', callback_data: `adm_confdel_${srv.id}` }],
                            [{ text: '❌ Batal', callback_data: 'admin_del_srv_list' }]
                        ]
                    }
                }
            ).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // EKSEKUSI HAPUS SERVER
        if (action.startsWith('adm_confdel_')) {
            const sId = action.replace('adm_confdel_', '');
            const srvs = readServers() || [];
            const target = srvs.find((s) => String(s.id) === String(sId));
            if (!target) {
                return bot.answerCallbackQuery(query.id, { text: 'Server sudah tidak ada!', show_alert: true }).catch(() => {});
            }

            const updatedSrvs = srvs.filter((s) => String(s.id) !== String(sId));
            writeServers(updatedSrvs);

            bot.editMessageText(`✅ <b>SERVER DIHAPUS!</b>\n\nServer <b>${escapeHtml(target.nama)}</b> berhasil dihapus dari daftar.`, {
                chat_id: chatId,
                message_id: msgId,
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [[{ text: '↩️ Kembali ke Kelola Server', callback_data: 'admin_server_menu' }]] }
            }).catch(() => {});
            return bot.answerCallbackQuery(query.id, { text: '✅ Server berhasil dihapus!' }).catch(() => {});
        }

        // ----------------------------------------
        // FITUR: ATUR DISKON RESELLER
        // ----------------------------------------
        if (action === 'admin_set_diskon') {
            const diskonSaatIni = getDiskonPersen();
            adminSessions[chatId] = { step: 'SET_DISKON' };
            bot.sendMessage(
                chatId,
                `<b>[ 🏷️ ATUR DISKON RESELLER ]</b>\n\nDiskon saat ini: <b>${diskonSaatIni}%</b>\n\nSilakan ketik angka persen diskon baru (0 - 90, contoh: <code>25</code>):\n<i>Ketik /cancel untuk membatalkan.</i>`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // ----------------------------------------
        // FITUR: MENU BROADCAST
        // ----------------------------------------
        if (action === 'admin_broadcast_menu') {
            const optBc = {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '📝 Broadcast Teks Saja', callback_data: 'admin_bc_text' }],
                        [{ text: '🖼️ Broadcast Gambar + Teks', callback_data: 'admin_bc_photo' }],
                        [{ text: '🎭 Broadcast Stiker', callback_data: 'admin_bc_sticker' }],
                        [{ text: '↩️ Kembali ke Panel Admin', callback_data: 'admin_main' }]
                    ]
                }
            };
            bot.editMessageText(`📢 <b>[ MENU BROADCAST USER ]</b>\n\nSilakan pilih jenis broadcast yang ingin dikirim ke semua pengguna:`, {
                chat_id: chatId,
                message_id: msgId,
                ...optBc
            }).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        if (action === 'admin_bc_text' || action === 'admin_bc_photo' || action === 'admin_bc_sticker') {
            if (isBroadcasting) {
                return bot.answerCallbackQuery(query.id, { text: '⏳ Broadcast sebelumnya masih berjalan!', show_alert: true }).catch(() => {});
            }
            if (action === 'admin_bc_text') {
                adminSessions[chatId] = { step: 'BC_TEXT' };
                bot.sendMessage(chatId, `📝 <b>[ BROADCAST TEKS ]</b>\n\nSilakan ketik pesan yang ingin dikirim ke semua user:\n<i>(Mendukung HTML. Ketik /cancel untuk batal)</i>`, { parse_mode: 'HTML' }).catch(() => {});
            } else if (action === 'admin_bc_photo') {
                adminSessions[chatId] = { step: 'BC_PHOTO' };
                bot.sendMessage(chatId, `🖼️ <b>[ BROADCAST GAMBAR + TEKS ]</b>\n\nSilakan kirim <b>Gambar</b> beserta <b>Caption/Teks</b>-nya dalam 1 pesan:\n<i>(Ketik /cancel untuk batal)</i>`, { parse_mode: 'HTML' }).catch(() => {});
            } else {
                adminSessions[chatId] = { step: 'BC_STICKER' };
                bot.sendMessage(chatId, `🎭 <b>[ BROADCAST STIKER ]</b>\n\nSilakan kirim <b>Stiker</b> yang ingin disebarkan ke semua user:\n<i>(Ketik /cancel untuk batal)</i>`, { parse_mode: 'HTML' }).catch(() => {});
            }
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }
        
                // ----------------------------------------
        // FITUR: MENU TEKS PROMOTE (TOMBOL BERWARNA)
        // ----------------------------------------
        if (action === 'admin_promote_menu') {
            bot.editMessageText(
                `📣 <b>[ MENU TEKS PROMOTE ]</b>\n\n` +
                `Pilih aksi di bawah ini:\n` +
                `• <b>Kirim Preview</b>: kirim pesan promote bersih ke chat ini (siap forward).\n` +
                `• <b>Broadcast Promote</b>: sebarkan langsung ke semua user bot.`,
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'HTML',
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: '👁️ Kirim Preview (Siap Forward)', callback_data: 'admin_promote_preview', style: 'primary' }],
                            [{ text: '📢 Broadcast Promote ke Semua User', callback_data: 'admin_promote_bc_ask', style: 'success' }],
                            [{ text: '↩️ Kembali ke Panel Admin', callback_data: 'admin_main' }]
                        ]
                    }
                }
            ).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        if (action === 'admin_promote_preview') {
            await bot.sendMessage(chatId, PROMOTE_TEXT, PROMOTE_OPTS).catch(() => {});
            return bot.answerCallbackQuery(query.id, { text: '✅ Preview promote terkirim!' }).catch(() => {});
        }

        if (action === 'admin_promote_bc_ask') {
            if (isBroadcasting) {
                return bot.answerCallbackQuery(query.id, { text: '⏳ Broadcast lain masih berjalan!', show_alert: true }).catch(() => {});
            }
            const totalUser = Object.keys(readDB()).length;
            bot.editMessageText(
                `⚠️ <b>KONFIRMASI BROADCAST PROMOTE</b>\n\n` +
                `Kirim pesan promote beserta tombol berwarna ke <b>${totalUser} user</b> sekarang?`,
                {
                    chat_id: chatId,
                    message_id: msgId,
                    parse_mode: 'HTML',
                    reply_markup: {
                        inline_keyboard: [
                            [
                                { text: '✅ Ya, Kirim', callback_data: 'admin_promote_bc_run', style: 'success' },
                                { text: '❌ Batal', callback_data: 'admin_promote_menu', style: 'danger' }
                            ]
                        ]
                    }
                }
            ).catch(() => {});
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        if (action === 'admin_promote_bc_run') {
            if (isBroadcasting) {
                return bot.answerCallbackQuery(query.id, { text: '⏳ Broadcast lain masih berjalan!', show_alert: true }).catch(() => {});
            }

            const targetUsers = Object.keys(readDB());
            if (targetUsers.length === 0) {
                return bot.answerCallbackQuery(query.id, { text: 'Belum ada user di database!', show_alert: true }).catch(() => {});
            }

            bot.answerCallbackQuery(query.id, { text: '⏳ Memulai broadcast promote...' }).catch(() => {});
            isBroadcasting = true;

            try {
                await bot.editMessageText(
                    `⏳ <i>Mengirim promote ke <b>${targetUsers.length}</b> user...</i>`,
                    { chat_id: chatId, message_id: msgId, parse_mode: 'HTML' }
                ).catch(() => {});

                let sukses = 0;
                let gagal = 0;

                for (const uid of targetUsers) {
                    try {
                        await bot.sendMessage(uid, PROMOTE_TEXT, PROMOTE_OPTS);
                        sukses++;
                    } catch {
                        gagal++;
                    }
                    await new Promise((r) => setTimeout(r, 80));
                }

                await bot.editMessageText(
                    `✅ <b>BROADCAST PROMOTE SELESAI!</b>\n\n` +
                    `👥 Total User : <b>${targetUsers.length}</b>\n` +
                    `🟢 Berhasil   : <b>${sukses}</b>\n` +
                    `🔴 Gagal      : <b>${gagal}</b>`,
                    {
                        chat_id: chatId,
                        message_id: msgId,
                        parse_mode: 'HTML',
                        reply_markup: {
                            inline_keyboard: [[{ text: '↩️ Kembali ke Panel Admin', callback_data: 'admin_main' }]]
                        }
                    }
                ).catch(() => {});
            } finally {
                isBroadcasting = false;
            }
            return;
        }        
    });
    
    // ==========================================
    // 3. TANGKAP INPUT DATA ADMIN
    // ==========================================
    bot.on('message', async (msg) => {
        const chatId = msg.chat.id;
        const text = msg.text;

        if (!adminSessions[chatId]) return;
        if (!isAdmin(chatId)) {
            delete adminSessions[chatId];
            return;
        }
        if (text && text.startsWith('/')) return;

        const session = adminSessions[chatId];
        const rawInput = String(text || '').trim();

        // PROSES TAMBAH SERVER BARU (wizard satu-satu)
        if (session.step && session.step.startsWith('ADD_SRV_')) {
            const d = session.data || (session.data = {});
            const ask = (text) => bot.sendMessage(chatId, text, { parse_mode: 'HTML' }).catch(() => {});
            const num = (label, min) => {
                if (!/^\d+$/.test(rawInput) || parseInt(rawInput, 10) < min) {
                    ask(`❌ ${label} harus angka bulat minimal ${min}. Coba lagi:`);
                    return null;
                }
                return parseInt(rawInput, 10);
            };

            if (session.step === 'ADD_SRV_NAMA') {
                if (!rawInput) return ask('❌ Nama tidak boleh kosong. Ketik nama servernya:');
                d.nama = rawInput; session.step = 'ADD_SRV_URL';
                return ask(`<b>[2/7] api_url</b> dari hasil <code>acil-api expose</code>?\nContoh: <code>https://sg1.contoh.com/acil-api</code>`);
            }
            if (session.step === 'ADD_SRV_URL') {
                let url = rawInput.replace(/\/+$/, '');
                if (!/^https?:\/\//.test(url)) url = `https://${url}`;
                if (!url.includes('.')) return ask('❌ Itu belum terlihat seperti alamat. Contoh: <code>https://sg1.contoh.com/acil-api</code>\nCoba lagi:');
                d.api_url = url; session.step = 'ADD_SRV_TOKEN';
                return ask(`<b>[3/7] api_token</b> dari hasil <code>acil-api expose</code>?\nTempel tokennya persis seperti yang tampil di VPS.`);
            }
            if (session.step === 'ADD_SRV_TOKEN') {
                if (rawInput.length < 10) return ask('❌ Tokennya terlalu pendek, sepertinya kepotong. Tempel ulang token lengkapnya:');
                d.api_token = rawInput; session.step = 'ADD_SRV_HARGA';
                return ask(`<b>[4/7] Harga per hari</b> dalam Rupiah?\nContoh ketik <code>250</code> artinya Rp250/hari (Rp7.500/bulan).`);
            }
            if (session.step === 'ADD_SRV_HARGA') {
                const v = num('Harga per hari', 1); if (v === null) return;
                d.harga_per_hari = v; session.step = 'ADD_SRV_LIMIT';
                return ask(`<b>[5/7] Limit IP</b> per akun?\nKetik <code>2</code> untuk maks 2 perangkat, atau <code>0</code> untuk unlimited.`);
            }
            if (session.step === 'ADD_SRV_LIMIT') {
                const v = num('Limit IP', 0); if (v === null) return;
                d.limit = v; session.step = 'ADD_SRV_QUOTA';
                return ask(`<b>[6/7] Quota GB</b> per akun?\nKetik <code>200</code> untuk 200 GB, atau <code>0</code> untuk unlimited.`);
            }
            if (session.step === 'ADD_SRV_QUOTA') {
                const v = num('Quota GB', 0); if (v === null) return;
                d.quota = v; session.step = 'ADD_SRV_STOK';
                return ask(`<b>[7/7] Max stok</b>, berapa akun maksimal di server ini?\nContoh ketik <code>30</code>.`);
            }
            if (session.step === 'ADD_SRV_STOK') {
                const v = num('Max stok', 1); if (v === null) return;
                d.stok_max = v;
                const srvDb = readServers() || [];
                const baseSlug = d.nama.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 8) || 'srv';
                let newId = `${baseSlug}${Math.floor(10 + Math.random() * 90)}`;
                while (srvDb.some((x) => String(x.id) === newId)) newId = `${baseSlug}${Math.floor(100 + Math.random() * 900)}`;
                const newSrv = { id: newId, ...d };
                srvDb.push(newSrv);
                writeServers(srvDb);
                delete adminSessions[chatId];
                let testNote = '';
                try {
                    const t = await callApi(newSrv, 'GET', '/api/v1/status');
                    testNote = t && t.status ? `\n\n🔌 <b>Tes koneksi API: BERHASIL</b> (host ${escapeHtml(t.data?.hostname || '-')})\nServer siap jualan.` : '\n\n⚠️ Tes koneksi menjawab tidak standar, cek token.';
                } catch (e) {
                    testNote = `\n\n⚠️ <b>Tes koneksi API GAGAL:</b> ${escapeHtml(e.message)}\nServer tetap tersimpan. Pastikan <code>acil-api expose</code> sudah dijalankan di VPS itu, lalu tes lagi dari menu Edit Server.`;
                }
                return bot.sendMessage(chatId,
                    `✅ <b>SERVER BERHASIL DITAMBAHKAN!</b>\n\n` +
                    `🌐 <b>${escapeHtml(d.nama)}</b> (<code>${escapeHtml(newId)}</code>)\n` +
                    `├ API    : <code>${escapeHtml(d.api_url)}</code>\n` +
                    `├ Harga  : <code>Rp ${rpFormat(d.harga_per_hari)}</code>/Hari\n` +
                    `├ Limit  : <b>${formatLimitLabel(d.limit)}</b>\n` +
                    `├ Quota  : <b>${formatQuotaLabel(d.quota)}</b>\n` +
                    `└ Stok   : <b>${d.stok_max} Akun</b>` + testNote,
                    { parse_mode: 'HTML' }).catch(() => {});
            }
            return;
        }

        // PROSES EDIT STOK SERVER
        else if (session.step === 'EDIT_STOK') {
            if (!/^\d+$/.test(rawInput) || parseInt(rawInput, 10) < 1) {
                return bot.sendMessage(chatId, '❌ Harap masukkan angka bulat minimal 1!').catch(() => {});
            }
            const newStok = parseInt(rawInput, 10);
            const srvDb = readServers() || [];
            const idx = srvDb.findIndex((s) => String(s.id) === String(session.server_id));
            delete adminSessions[chatId];

            if (idx === -1) {
                return bot.sendMessage(chatId, '❌ Server tidak ditemukan (mungkin sudah dihapus).').catch(() => {});
            }

            srvDb[idx].stok_max = newStok;
            writeServers(srvDb);
            return bot.sendMessage(
                chatId,
                `✅ <b>Kapasitas Server Diubah!</b>\nStok Maksimal <b>${escapeHtml(srvDb[idx].nama)}</b> sekarang <b>${newStok} Akun</b>.`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }

        // PROSES EDIT LIMIT IP SERVER
        else if (session.step === 'EDIT_LIMIT_IP') {
            if (!/^\d+$/.test(rawInput)) {
                return bot.sendMessage(chatId, '❌ Harap masukkan angka bulat (0 = Unlimited)!').catch(() => {});
            }
            const newLimit = parseInt(rawInput, 10);
            const srvDb = readServers() || [];
            const idx = srvDb.findIndex((s) => String(s.id) === String(session.server_id));
            delete adminSessions[chatId];

            if (idx === -1) {
                return bot.sendMessage(chatId, '❌ Server tidak ditemukan (mungkin sudah dihapus).').catch(() => {});
            }

            srvDb[idx].limit = newLimit;
            writeServers(srvDb);
            return bot.sendMessage(
                chatId,
                `✅ <b>Limit IP Server Diubah!</b>\nLimit IP <b>${escapeHtml(srvDb[idx].nama)}</b> sekarang <b>${formatLimitLabel(newLimit)}</b>.`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }

        // PROSES EDIT QUOTA GB SERVER
        else if (session.step === 'EDIT_QUOTA_GB') {
            if (!/^\d+$/.test(rawInput)) {
                return bot.sendMessage(chatId, '❌ Harap masukkan angka bulat (0 = Unlimited)!').catch(() => {});
            }
            const newQuota = parseInt(rawInput, 10);
            const srvDb = readServers() || [];
            const idx = srvDb.findIndex((s) => String(s.id) === String(session.server_id));
            delete adminSessions[chatId];

            if (idx === -1) {
                return bot.sendMessage(chatId, '❌ Server tidak ditemukan (mungkin sudah dihapus).').catch(() => {});
            }

            srvDb[idx].quota = newQuota;
            writeServers(srvDb);
            return bot.sendMessage(
                chatId,
                `✅ <b>Quota Server Diubah!</b>\nQuota <b>${escapeHtml(srvDb[idx].nama)}</b> sekarang <b>${formatQuotaLabel(newQuota)}</b>.`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }

        // PROSES EDIT HARGA PER HARI
        else if (session.step === 'EDIT_HARGA_HARI') {
            if (!/^\d+$/.test(rawInput) || parseInt(rawInput, 10) < 1) {
                return bot.sendMessage(chatId, '❌ Harap masukkan angka harga bulat minimal 1!').catch(() => {});
            }
            const newHarga = parseInt(rawInput, 10);
            const srvDb = readServers() || [];
            const idx = srvDb.findIndex((s) => String(s.id) === String(session.server_id));
            delete adminSessions[chatId];

            if (idx === -1) {
                return bot.sendMessage(chatId, '❌ Server tidak ditemukan (mungkin sudah dihapus).').catch(() => {});
            }

            srvDb[idx].harga_per_hari = newHarga;
            writeServers(srvDb);

            return bot.sendMessage(
                chatId,
                `✅ <b>Harga Server Diperbarui!</b>\n\n🌐 <b>${escapeHtml(srvDb[idx].nama)}</b>\n├ Harga/Hari  : <code>Rp ${rpFormat(newHarga)}</code>\n└ Harga/30Hr  : <code>Rp ${rpFormat(newHarga * 30)}</code>`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }

        // PROSES EDIT HARGA PER BULAN
        else if (session.step === 'EDIT_HARGA_BULAN') {
            if (!/^\d+$/.test(rawInput) || parseInt(rawInput, 10) < 30) {
                return bot.sendMessage(chatId, '❌ Harap masukkan angka harga bulanan bulat (minimal 30)!').catch(() => {});
            }
            const hargaBulan = parseInt(rawInput, 10);
            const newHargaHari = Math.max(1, Math.round(hargaBulan / 30));
            const srvDb = readServers() || [];
            const idx = srvDb.findIndex((s) => String(s.id) === String(session.server_id));
            delete adminSessions[chatId];

            if (idx === -1) {
                return bot.sendMessage(chatId, '❌ Server tidak ditemukan (mungkin sudah dihapus).').catch(() => {});
            }

            srvDb[idx].harga_per_hari = newHargaHari;
            writeServers(srvDb);

            return bot.sendMessage(
                chatId,
                `✅ <b>Harga Server Diperbarui!</b>\n\n🌐 <b>${escapeHtml(srvDb[idx].nama)}</b>\n├ Harga/Hari  : <code>Rp ${rpFormat(newHargaHari)}</code>\n└ Harga/30Hr  : <code>Rp ${rpFormat(newHargaHari * 30)}</code>`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }

        else if (session.step === 'EDIT_API_TOKEN') {
            if (rawInput.length < 10) {
                return bot.sendMessage(chatId, '❌ Token terlalu pendek, sepertinya kepotong. Tempel ulang token lengkapnya:').catch(() => {});
            }
            const srvDb = readServers() || [];
            const idx = srvDb.findIndex((x) => String(x.id) === String(session.server_id));
            delete adminSessions[chatId];
            if (idx === -1) return bot.sendMessage(chatId, '❌ Server tidak ditemukan.').catch(() => {});
            srvDb[idx].api_token = rawInput;
            writeServers(srvDb);
            let note = '';
            try {
                const t = await callApi(srvDb[idx], 'GET', '/api/v1/status');
                note = t && t.status ? '\n🔌 Tes koneksi: <b>BERHASIL</b>' : '\n⚠️ Tes koneksi menjawab tidak standar.';
            } catch (e) { note = `\n⚠️ Tes koneksi gagal: ${escapeHtml(e.message)}`; }
            return bot.sendMessage(chatId, `✅ <b>API Token diperbarui</b> untuk ${escapeHtml(srvDb[idx].nama)}.${note}`, { parse_mode: 'HTML' }).catch(() => {});
        }

        // PROSES TAMBAH / KURANG SALDO USER
        else if (session.step === 'USER_SALDO') {
            if (!/^\d+$/.test(rawInput) || parseInt(rawInput, 10) <= 0) {
                return bot.sendMessage(chatId, '❌ Nominal harus angka bulat lebih dari 0! Ketik ulang nominal:').catch(() => {});
            }
            const amount = parseInt(rawInput, 10);
            const targetId = session.targetId;
            const db = readDB();

            if (!db[targetId]) {
                delete adminSessions[chatId];
                return bot.sendMessage(chatId, '❌ User tidak ditemukan.').catch(() => {});
            }

            const currentSaldo = Number(db[targetId].saldo || 0);
            if (session.actionType === 'TAMBAH') {
                db[targetId].saldo = currentSaldo + amount;
            } else {
                if (currentSaldo < amount) {
                    return bot.sendMessage(
                        chatId,
                        `❌ Gagal! Saldo user tidak cukup.\nSisa saldo: Rp ${rpFormat(currentSaldo)}\nKetik ulang nominal:`
                    ).catch(() => {});
                }
                db[targetId].saldo = currentSaldo - amount;
            }

            writeDB(db);
            delete adminSessions[chatId];

            const formatAmount = `Rp ${rpFormat(amount)}`;
            const formatSisa = `Rp ${rpFormat(db[targetId].saldo)}`;
            const unameDisp = db[targetId].username ? `@${escapeHtml(db[targetId].username)}` : `ID:${escapeHtml(targetId)}`;

            bot.sendMessage(
                chatId,
                `✅ <b>SUKSES!</b>\n\nSaldo ${unameDisp} berhasil di-${session.actionType.toLowerCase()} sebesar <b>${formatAmount}</b>.\n💰 Saldo Akhir User: <code>${formatSisa}</code>`,
                { parse_mode: 'HTML' }
            ).catch(() => {});

            const msgToUser = session.actionType === 'TAMBAH'
                ? `🎉 <b>SELAMAT!</b>\nAdmin telah menambahkan saldo ke akun Anda sebesar <b>${formatAmount}</b>.\n💰 Saldo Anda Sekarang: <code>${formatSisa}</code>`
                : `⚠️ <b>INFORMASI</b>\nAdmin telah mengurangi saldo akun Anda sebesar <b>${formatAmount}</b>.\n💰 Saldo Anda Sekarang: <code>${formatSisa}</code>`;
            bot.sendMessage(targetId, msgToUser, { parse_mode: 'HTML' }).catch(() => {});
        }

        // PROSES UPGRADE RESELLER
        else if (session.step === 'SET_RESELLER_2') {
            if (!/^\d+$/.test(rawInput) || parseInt(rawInput, 10) < 1 || parseInt(rawInput, 10) > 3650) {
                return bot.sendMessage(chatId, '❌ Harap masukkan angka hari antara 1 sampai 3650! Ketik ulang:').catch(() => {});
            }
            const hari = parseInt(rawInput, 10);
            const targetId = session.targetId;
            const db = readDB();

            if (!db[targetId]) {
                delete adminSessions[chatId];
                return bot.sendMessage(chatId, '❌ User tidak ditemukan.').catch(() => {});
            }

            const expDate = new Date(Date.now() + hari * 86400000);
            db[targetId].is_reseller = true;
            db[targetId].reseller_expired = expDate.toISOString();
            writeDB(db);
            delete adminSessions[chatId];

            const tglExpired = formatDateWIB(expDate);
            const unameDisp = db[targetId].username ? `@${escapeHtml(db[targetId].username)}` : `ID:${escapeHtml(targetId)}`;

            bot.sendMessage(
                chatId,
                `✅ <b>BERHASIL!</b>\nUser ${unameDisp} sekarang menjadi <b>RESELLER</b> selama ${hari} Hari.\n⏳ <i>Berlaku s/d: ${tglExpired}</i>`,
                { parse_mode: 'HTML' }
            ).catch(() => {});

            bot.sendMessage(
                targetId,
                `🎉 <b>SELAMAT!</b>\nAkun Anda telah diupgrade menjadi <b>RESELLER</b> oleh Admin selama ${hari} Hari.\n⏳ <i>Berlaku s/d: ${tglExpired}</i>`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }

        // PROSES SIMPAN DISKON RESELLER
        else if (session.step === 'SET_DISKON') {
            if (!/^\d+$/.test(rawInput)) {
                return bot.sendMessage(chatId, '❌ Masukkan angka bulat antara <b>0</b> sampai <b>90</b>!', { parse_mode: 'HTML' }).catch(() => {});
            }
            const persen = parseInt(rawInput, 10);
            if (persen < 0 || persen > 90) {
                return bot.sendMessage(chatId, '❌ Masukkan angka antara <b>0</b> sampai <b>90</b>!', { parse_mode: 'HTML' }).catch(() => {});
            }

            setDiskonPersen(persen);
            delete adminSessions[chatId];
            return bot.sendMessage(
                chatId,
                `✅ <b>DISKON RESELLER DIPERBARUI!</b>\nSemua Reseller aktif sekarang mendapat diskon <b>${persen}%</b> di semua server.`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }

        // PROSES EKSEKUSI BROADCAST (TEKS / GAMBAR / STIKER)
        else if (session.step === 'BC_TEXT' || session.step === 'BC_PHOTO' || session.step === 'BC_STICKER') {
            if (session.step === 'BC_TEXT' && !text) {
                return bot.sendMessage(chatId, '❌ Harap kirim <b>pesan teks</b>! (Atau ketik /cancel untuk batal)', { parse_mode: 'HTML' }).catch(() => {});
            }
            if (session.step === 'BC_PHOTO' && !msg.photo) {
                return bot.sendMessage(chatId, '❌ Harap kirim <b>gambar</b> (boleh pakai caption)! (Atau ketik /cancel untuk batal)', { parse_mode: 'HTML' }).catch(() => {});
            }
            if (session.step === 'BC_STICKER' && !msg.sticker) {
                return bot.sendMessage(chatId, '❌ Harap kirim <b>stiker</b>! (Atau ketik /cancel untuk batal)', { parse_mode: 'HTML' }).catch(() => {});
            }
            if (isBroadcasting) {
                return bot.sendMessage(chatId, '⏳ Broadcast lain masih berjalan, mohon tunggu selesai.').catch(() => {});
            }

            const db = readDB();
            const targetUsers = Object.keys(db);
            const bcType = session.step;
            delete adminSessions[chatId];
            isBroadcasting = true;

            try {
                const statusMsg = await bot.sendMessage(
                    chatId,
                    `⏳ <i>Memulai broadcast ke <b>${targetUsers.length}</b> user...</i>`,
                    { parse_mode: 'HTML' }
                );

                let sukses = 0;
                let gagal = 0;

                for (const uid of targetUsers) {
                    try {
                        if (bcType === 'BC_TEXT') {
                            await bot.sendMessage(uid, text, { parse_mode: 'HTML' });
                        } else if (bcType === 'BC_PHOTO') {
                            const fileId = msg.photo[msg.photo.length - 1].file_id;
                            await bot.sendPhoto(uid, fileId, { caption: msg.caption || '', parse_mode: 'HTML' });
                        } else if (bcType === 'BC_STICKER') {
                            await bot.sendSticker(uid, msg.sticker.file_id);
                        }
                        sukses++;
                    } catch {
                        gagal++;
                    }
                    await new Promise((r) => setTimeout(r, 80));
                }

                await bot.editMessageText(
                    `✅ <b>BROADCAST SELESAI!</b>\n\n` +
                    `👥 Total User : <b>${targetUsers.length}</b>\n` +
                    `🟢 Berhasil   : <b>${sukses}</b>\n` +
                    `🔴 Gagal      : <b>${gagal}</b>`,
                    { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'HTML' }
                ).catch(() => {});
            } finally {
                isBroadcasting = false;
            }
        }
    });
};