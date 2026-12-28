const fs = require('fs');
const path = require('path');
const { readServers } = require('./server.js');
const {
    formatDetailAkun,
    fetchUsageQuota,
    formatBytes,
    escapeHtml
} = require('./detailakun.js');
const { hitungHarga } = require('./diskon.js');

const dbPath = './asset/users.json';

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

function getTodayWIB() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());
}

function rpFormat(num) {
    const n = Number(num);
    if (!Number.isFinite(n)) return '0';
    return new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0 }).format(n);
}

function formatLimitLabel(limitRaw, suffix = 'IP') {
    if (limitRaw === undefined || limitRaw === null || limitRaw === '') return `1 ${suffix}`;
    const n = Number(limitRaw);
    if (!Number.isFinite(n) || n <= 0) return 'Unlimited';
    return `${n} ${suffix}`;
}

function formatQuotaLabel(quotaRaw) {
    const n = Number(quotaRaw || 0);
    if (!Number.isFinite(n) || n <= 0) return 'Unlimited';
    return `${n} GB`;
}

// Cek status expired akurat (WIB untuk reguler, timestamp untuk trial)
function isAkunExpired(akun, todayWIB, nowMs) {
    if (!akun) return true;
    if (akun.is_trial) {
        if (akun.trial_expires_at) {
            const expMs = new Date(akun.trial_expires_at).getTime();
            if (Number.isFinite(expMs)) return nowMs >= expMs;
        }
        if (akun.dibuat_pada) {
            const menit = Number(akun.trial_menit || 30);
            const createdMs = new Date(akun.dibuat_pada).getTime();
            if (Number.isFinite(createdMs)) return (nowMs - createdMs) >= (menit * 60 * 1000);
        }
        return false;
    }

    if (akun.notif_exp_sent === true) return true;

    const expStr = String(akun.expired || '').trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(expStr)) {
        return todayWIB >= expStr.slice(0, 10);
    }
    return false;
}

// ==========================================
// PENGATURAN FORCE SUBSCRIBE
// ==========================================
const CHANNEL_USERNAME = '@AcilTestimoni';
const CHANNEL_LINK = 'https://t.me/AcilTestimoni';
const ADMIN_ID = 6355497501;

// ==========================================
// PENGATURAN GAMBAR MENU UTAMA (LOCAL CACHE)
// ==========================================
const MENU_BANNER_URL = 'https://i.ibb.co.com/QFzrwR5X/367146.png';
const MENU_BANNER_PATH = './asset/menu_banner.jpg';
let cachedBannerFileId = null;

async function ensureBannerLocal() {
    if (fs.existsSync(MENU_BANNER_PATH)) return MENU_BANNER_PATH;
    const dir = path.dirname(MENU_BANNER_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const res = await fetch(MENU_BANNER_URL);
    if (!res.ok) throw new Error('Gagal mengunduh gambar banner');
    const buffer = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(MENU_BANNER_PATH, buffer);
    return MENU_BANNER_PATH;
}

// Helper transisi aman dari pesan foto (Menu Utama) ke pesan teks (Submenu)
function editOrSend(bot, query, text, opts) {
    const chatId = query.message.chat.id;
    const messageId = query.message.message_id;
    if (query.message.photo) {
        bot.deleteMessage(chatId, messageId).catch(() => {});
        return bot.sendMessage(chatId, text, opts).catch(() => {});
    }
    return bot.editMessageText(text, { chat_id: chatId, message_id: messageId, ...opts }).catch((err) => {
        if (String(err?.message || '').includes('message is not modified')) return;
        return bot.sendMessage(chatId, text, opts).catch(() => {});
    });
}

// Fungsi memanggil Menu Utama (Desain Box Informasi & Statistik)
async function tampilkanMenuUtama(bot, chatId, username) {
    const startTime = performance.now();
    const db = readDB();
    let dbDirty = false;

    if (!db[chatId]) {
        db[chatId] = { id: chatId, username: username || 'Member', saldo: 0, akun: [], claimed_trx: [] };
        dbDirty = true;
    } else {
        if (!db[chatId].id) {
            db[chatId].id = chatId;
            dbDirty = true;
        }
        if (username && db[chatId].username !== username) {
            db[chatId].username = username;
            dbDirty = true;
        }
    }
    if (dbDirty) writeDB(db);

    const userDb = db[chatId];
    const displayUser = escapeHtml(userDb.username || username || 'Member');
    const formatSaldo = rpFormat(userDb.saldo || 0);

    // Patokan waktu akurat WIB (+07:00)
    const todayWIB = getTodayWIB();
    const startOfDayMs = new Date(`${todayWIB}T00:00:00+07:00`).getTime();
    const startOfWeekMs = startOfDayMs - (7 * 86400000);
    const startOfMonthMs = new Date(`${todayWIB.slice(0, 7)}-01T00:00:00+07:00`).getTime();

    // Hitung Statistik Anda, Global, & Top 3 Bulan Ini
    let userHariIni = 0, userMingguIni = 0, userBulanIni = 0;
    let globalHariIni = 0, globalMingguIni = 0, globalBulanIni = 0;
    const leaderboardBuyer = [];
    const leaderboardReseller = [];

    Object.entries(db).forEach(([uid, u]) => {
        if (!u || !Array.isArray(u.akun)) return;
        let countBulanPaid = 0;

        u.akun.forEach((akun) => {
            if (!akun || !akun.dibuat_pada) return;
            const tglMs = new Date(akun.dibuat_pada).getTime();
            if (!Number.isFinite(tglMs)) return;

            const isToday = tglMs >= startOfDayMs;
            const isWeek = tglMs >= startOfWeekMs;
            const isMonth = tglMs >= startOfMonthMs;

            if (isToday) globalHariIni++;
            if (isWeek) globalMingguIni++;
            if (isMonth) {
                globalBulanIni++;
                if (!akun.is_trial) countBulanPaid++;
            }

            if (String(uid) === String(chatId)) {
                if (isToday) userHariIni++;
                if (isWeek) userMingguIni++;
                if (isMonth) userBulanIni++;
            }
        });

        if (countBulanPaid > 0) {
            const entry = {
                nama: escapeHtml(u.username || `User ${String(uid).slice(-4)}`),
                total: countBulanPaid
            };
            const { isReseller } = hitungHarga(u, 1000);

            if (isReseller) {
                leaderboardReseller.push(entry);
            } else {
                leaderboardBuyer.push(entry);
            }
        }
    });

    const medali = ['🥇', '🥈', '🥉'];
    const formatTop3 = (list) => {
        const top3 = [...list].sort((a, b) => b.total - a.total).slice(0, 3);
        return top3.length > 0
            ? top3.map((item, i) => {
                const prefix = i === top3.length - 1 ? '└' : '├';
                return `${prefix} ${medali[i]} <b>@${item.nama}</b> — <code>${item.total} akun</code>`;
            }).join('\n')
            : `└ <i>Belum ada data :(</i>`;
    };

    const top3BuyerText = formatTop3(leaderboardBuyer);
    const top3ResellerText = formatTop3(leaderboardReseller);

    const totalUsers = Object.keys(db).length;
    const latency = (performance.now() - startTime).toFixed(2);

    const { isReseller, persen } = hitungHarga(userDb, 1000);
    let profilBlock =
        `👤 <b>𝐏𝐫𝐨𝐟𝐢𝐥 𝐀𝐧𝐝𝐚</b>\n` +
        `├ 𝐈𝐃     : <code>${escapeHtml(userDb.id || chatId)}</code>\n`;

    if (isReseller) {
        const rawExp = userDb.reseller_exp || userDb.reseller_expired || userDb.reseller_until;
        let expReseller = 'Permanen';
        if (rawExp) {
            const d = new Date(rawExp);
            expReseller = !isNaN(d.getTime())
                ? d.toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', year: 'numeric' })
                : String(rawExp);
        }

        profilBlock +=
            `├ 𝐒𝐚𝐥𝐝𝐨  : <code>Rp ${formatSaldo}</code>\n` +
            `├ 𝐒𝐭𝐚𝐭𝐮𝐬 : <b>👑 Reseller (-${persen}%)</b>\n` +
            `└ 𝐀𝐤𝐭𝐢𝐟  : <code>${escapeHtml(expReseller)}</code>\n`;
    } else {
        profilBlock += `└ 𝐒𝐚𝐥𝐝𝐨  : <code>Rp ${formatSaldo}</code>\n`;
    }

    const welcomeText =
        `🌀 <b>𝐀𝐂𝐈𝐋𝐓𝐔𝐍𝐍𝐄𝐋𝐈𝐍𝐆 𝐁𝐎𝐓</b>\n` +
        `<i>Halo, <b>@${displayUser}</b>! Selamat datang kembali.</i>\n` +
        `<blockquote>` +
        `${profilBlock}` +
        `📊 <b>𝐒𝐭𝐚𝐭𝐢𝐬𝐭𝐢𝐤 𝐀𝐧𝐝𝐚</b>\n` +
        `├ 𝐇𝐚𝐫𝐢 𝐈𝐧𝐢   : <b>${userHariIni}</b> <i>akun</i>\n` +
        `├ 𝐌𝐢𝐧𝐠𝐠𝐮 𝐈𝐧𝐢 : <b>${userMingguIni}</b> <i>akun</i>\n` +
        `└ 𝐁𝐮𝐥𝐚𝐧 𝐈𝐧𝐢  : <b>${userBulanIni}</b> <i>akun</i>\n` +
        `🌐 <b>𝐒𝐭𝐚𝐭𝐢𝐬𝐭𝐢𝐤 𝐆𝐥𝐨𝐛𝐚𝐥</b>\n` +
        `├ 𝐇𝐚𝐫𝐢 𝐈𝐧𝐢   : <b>${globalHariIni}</b> <i>akun</i>\n` +
        `├ 𝐌𝐢𝐧𝐠𝐠𝐮 𝐈𝐧𝐢 : <b>${globalMingguIni}</b> <i>akun</i>\n` +
        `└ 𝐁𝐮𝐥𝐚𝐧 𝐈𝐧𝐢  : <b>${globalBulanIni}</b> <i>akun</i>\n` +
        `🛒 <b>𝐓𝐨𝐩 𝟑 𝐁𝐮𝐲𝐞𝐫 (𝐁𝐮𝐥𝐚𝐧 𝐈𝐧𝐢)</b>\n` +
        `${top3BuyerText}\n` +
        `🏆 <b>𝐓𝐨𝐩 𝟑 𝐑𝐞𝐬𝐞𝐥𝐥𝐞𝐫 (𝐁𝐮𝐥𝐚𝐧 𝐈𝐧𝐢)</b>\n` +
        `${top3ResellerText}\n` +
        `⚙️ <b>𝐒𝐢𝐬𝐭𝐞𝐦</b>\n` +
        `├ 𝐏𝐞𝐧𝐠𝐠𝐮𝐧𝐚 : <b>${totalUsers}</b> <i>user</i>\n` +
        `└ 𝐋𝐚𝐭𝐞𝐧𝐜𝐲  : <code>${latency} ms</code>` +
        `</blockquote>\n` +
        `<i>Silakan pilih menu layanan di bawah ini:</i>`;

    const options = {
        parse_mode: 'HTML',
        reply_markup: {
            inline_keyboard: [
                [
                    { text: 'Buat Akun', callback_data: 'menu_create_main', style: 'success', icon_custom_emoji_id: '5368324170671202286' },
                    { text: 'Renew Akun', callback_data: 'menu_renew_main', style: 'primary', icon_custom_emoji_id: '5368324170671202286' }
                ],
                [
                    { text: 'Trial Gratis', callback_data: 'menu_trial', style: 'primary', icon_custom_emoji_id: '5368324170671202286' },
                    { text: 'Daftar Akun', callback_data: 'menu_list_akun', style: 'primary', icon_custom_emoji_id: '5368324170671202286' }
                ],
                [
                    { text: 'Top Up Saldo • QRIS', callback_data: 'menu_topup', style: 'success', icon_custom_emoji_id: '5368324170671202286' }
                ],
                [
                    { text: 'Hubungi Admin', url: 'https://t.me/AcilOffcial', style: 'danger', icon_custom_emoji_id: '5368324170671202286' }
                ]
            ]
        }
    };

    try {
        const photoSource = cachedBannerFileId || fs.createReadStream(await ensureBannerLocal());
        const sent = await bot.sendPhoto(chatId, photoSource, {
            caption: welcomeText,
            ...options
        });
        if (!cachedBannerFileId && sent.photo && sent.photo.length > 0) {
            cachedBannerFileId = sent.photo[sent.photo.length - 1].file_id;
        }
    } catch (err) {
        console.error('[ERR MENU BANNER]:', err.message);
        bot.sendMessage(chatId, welcomeText, options).catch(() => {});
    }
}

module.exports = (bot, runRemoteBash) => {

    // ==========================================
    // 1. PESAN AWAL (/start) & CEK JOIN CHANNEL
    // ==========================================
    bot.onText(/^\/start(?:\s|$|@)/, async (msg) => {
        const chatId = msg.chat.id;
        const username = msg.from.username || msg.from.first_name || 'User';

        if (String(chatId) !== String(ADMIN_ID)) {
            const safeName = escapeHtml(msg.from.first_name || 'User');
            const usernameText = msg.from.username ? `@${escapeHtml(msg.from.username)}` : '-';
            const waktuWIB = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) + ' WIB';

            const notifAdmin =
                `<b>Notifikasi User Start Bot</b>\n` +
                `<blockquote>` +
                `├ Nama     : <a href="tg://user?id=${chatId}">${safeName}</a>\n` +
                `├ Username : ${usernameText}\n` +
                `├ ID       : <code>${chatId}</code>\n` +
                `└ Waktu    : ${waktuWIB}` +
                `</blockquote>`;

            bot.sendMessage(ADMIN_ID, notifAdmin, { parse_mode: 'HTML' }).catch(() => {});
        }

        try {
            const chatMember = await bot.getChatMember(CHANNEL_USERNAME, chatId);

            if (chatMember.status === 'left' || chatMember.status === 'kicked') {
                return bot.sendMessage(
                    chatId,
                    `⚠️ <b>AKSES DITOLAK!</b>\n\nUntuk menggunakan bot ini, Anda <b>WAJIB</b> bergabung ke channel testimoni kami terlebih dahulu.\n\nSilakan klik tombol join di bawah ini, lalu klik <b>Cek Status</b> jika sudah bergabung.`,
                    {
                        parse_mode: 'HTML',
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: '📢 JOIN CHANNEL', url: CHANNEL_LINK }],
                                [{ text: '🔄 Cek Status', callback_data: 'cek_join_channel' }]
                            ]
                        }
                    }
                ).catch(() => {});
            }
        } catch (error) {
            console.log('Error getChatMember:', error.message);
            return bot.sendMessage(
                chatId,
                `⚠️ <i>Sistem gagal mengecek channel. Pastikan bot sudah dijadikan ADMIN di channel ${escapeHtml(CHANNEL_USERNAME)}.</i>`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }

        tampilkanMenuUtama(bot, chatId, username);
    });

    // ==========================================
    // 1B. SAMBUTAN OTOMATIS DI CHANNEL SAAT USER JOIN
    // ==========================================
    bot.on('chat_member', async (update) => {
        try {
            const chat = update.chat;
            const oldStatus = update.old_chat_member?.status;
            const newStatus = update.new_chat_member?.status;
            const user = update.new_chat_member?.user;

            if (!user || user.is_bot) return;

            const isTargetChannel =
                String(chat.id) === String(CHANNEL_USERNAME) ||
                (chat.username && `@${chat.username.toLowerCase()}` === String(CHANNEL_USERNAME).toLowerCase());

            if (!isTargetChannel) return;

            if ((oldStatus === 'left' || oldStatus === 'kicked') && newStatus === 'member') {
                const safeName = escapeHtml(user.first_name || 'Kak');
                const mention = `<a href="tg://user?id=${user.id}">${safeName}</a>`;
                const usernameText = user.username ? `@${escapeHtml(user.username)}` : '-';
                const safeTitle = escapeHtml(chat.title || 'channel kami');

                const textWelcome =
                    `<b>Selamat datang, ${mention}</b>\n` +
                    `<blockquote>` +
                    `├ Nama     : ${safeName}\n` +
                    `├ Username : ${usernameText}\n` +
                    `└ ID       : <code>${user.id}</code>` +
                    `</blockquote>\n\n` +
                    `Terima kasih sudah bergabung di <b>${safeTitle}</b>. Di sini Anda bisa mengikuti info update server, promo, serta testimoni terbaru.\n\n` +
                    `Jika ingin langsung membuat akun, silakan gunakan layanan bot order VPN otomatis 24 jam melalui tombol di bawah ini.`;

                await bot.sendMessage(chat.id, textWelcome, {
                    parse_mode: 'HTML',
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: 'Order VPN Otomatis', url: 'https://t.me/ZivpnCilz_bot', style: 'primary' }]
                        ]
                    }
                });
            }
        } catch (err) {
            console.log('Error chat_member:', err.message);
        }
    });

    // ==========================================
    // 2. LOGIKA KETIKA TOMBOL DITEKAN
    // ==========================================
    bot.on('callback_query', async (query) => {
        if (!query.message) return;

        const chatId = query.message.chat.id;
        const action = String(query.data || '');
        const username = query.from.username || query.from.first_name || 'User';

        // ------------------------------------------
        // TOMBOL CEK STATUS JOIN / KEMBALI MENU UTAMA
        // ------------------------------------------
        if (action === 'cek_join_channel') {
            try {
                const chatMember = await bot.getChatMember(CHANNEL_USERNAME, chatId);
                if (chatMember.status === 'left' || chatMember.status === 'kicked') {
                    return bot.answerCallbackQuery(query.id, {
                        text: "❌ ANDA BELUM BERGABUNG! Silakan klik tombol 'JOIN CHANNEL' terlebih dahulu.",
                        show_alert: true
                    }).catch(() => {});
                }
                bot.answerCallbackQuery(query.id, { text: '✅ Terima kasih sudah bergabung!' }).catch(() => {});
                bot.deleteMessage(chatId, query.message.message_id).catch(() => {});
                return tampilkanMenuUtama(bot, chatId, username);
            } catch {
                return bot.answerCallbackQuery(query.id, { text: '⚠️ Error mengecek status.', show_alert: true }).catch(() => {});
            }
        }

        // ------------------------------------------
        // MENU BUAT AKUN -> DAFTAR SERVER DENGAN STOK ASLI
        // ------------------------------------------
        else if (action === 'menu_create_main') {
            const daftarServer = readServers() || [];
            if (daftarServer.length === 0) {
                return bot.answerCallbackQuery(query.id, { text: '❌ Belum ada server tersedia.', show_alert: true }).catch(() => {});
            }

            const keyboard = [];
            const db = readDB();
            const todayWIB = getTodayWIB();
            const nowMs = Date.now();

            let textMenu = `🌀 <b>𝐃𝐀𝐅𝐓𝐀𝐑 𝐒𝐄𝐑𝐕𝐄𝐑 𝐕𝐏𝐍</b> 🌀\n`;
            textMenu += `<i>Pilih lokasi server terbaik untuk koneksi Anda:</i>\n\n`;

            daftarServer.forEach((srv) => {
                let totalTerpakai = 0;
                Object.values(db).forEach((user) => {
                    if (!user || !Array.isArray(user.akun)) return;
                    user.akun.forEach((akun) => {
                        if (String(akun?.server_id || '') === String(srv.id) && !isAkunExpired(akun, todayWIB, nowMs)) {
                            totalTerpakai++;
                        }
                    });
                });

                const stokMax = Number(srv.stok_max || 20);
                const sisaStok = stokMax - totalTerpakai;
                const isFull = sisaStok <= 0;

                const limitLabel = formatLimitLabel(srv.limit, 'IP');
                const quotaLabel = formatQuotaLabel(srv.quota);
                const { harga, isReseller, persen } = hitungHarga(db[chatId], srv.harga_per_hari);
                const rpHari = rpFormat(harga);
                const rpBulan = rpFormat(harga * 30);
                const tagDiskon = isReseller ? ` <i>(👑 -${persen}%)</i>` : '';
                const srvNameRaw = String(srv.nama || srv.id).split('(')[0].trim();

                textMenu += `🌐 <b>${escapeHtml(srvNameRaw)}</b>\n`;
                textMenu += `├ 𝐏𝐫𝐨𝐭𝐨𝐤𝐨𝐥 : <i>SSH &amp; Xray</i>\n`;
                textMenu += `├ 𝐓𝐚𝐫𝐢𝐟    : <code>Rp ${rpHari}</code>/Hr | <code>Rp ${rpBulan}</code>/30Hr${tagDiskon}\n`;
                textMenu += `├ 𝐋𝐢𝐦𝐢𝐭    : <b>${limitLabel}</b> • <i>Quota ${quotaLabel}</i>\n`;
                textMenu += `└ 𝐒𝐭𝐨𝐤     : ${isFull ? '<b><i>PENUH (FULL)</i></b>' : `<b>${sisaStok} Tersedia</b>`}\n\n`;

                if (!isFull) {
                    keyboard.push([{ text: `🌐 ${srvNameRaw} - Rp ${rpHari}/Hari`, callback_data: `pick_srv_${srv.id}`, style: 'primary' }]);
                } else {
                    keyboard.push([{ text: `❌ ${srvNameRaw} (FULL)`, callback_data: 'alert_full', style: 'danger' }]);
                }
            });

            textMenu += `<i>Silakan pilih server di bawah ini untuk membuat akun:</i>`;
            keyboard.push([{ text: 'Kembali ke Menu Utama', callback_data: 'cek_join_channel', style: 'danger' }]);

            editOrSend(bot, query, textMenu, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        else if (action === 'alert_full') {
            return bot.answerCallbackQuery(query.id, { text: '❌ SERVER PENUH! Silakan pilih server lain.', show_alert: true }).catch(() => {});
        }

        // ------------------------------------------
        // PILIH SERVER -> MUNCUL PILIHAN VPN
        // ------------------------------------------
        else if (action.startsWith('pick_srv_')) {
            const serverId = action.replace('pick_srv_', '');
            const daftarServer = readServers() || [];
            const srvData = daftarServer.find((s) => String(s.id) === String(serverId));
            if (!srvData) {
                return bot.answerCallbackQuery(query.id, { text: '❌ Server tidak ditemukan.', show_alert: true }).catch(() => {});
            }

            const optsVpn = {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: 'SSH', callback_data: `create_ssh_${serverId}`, style: 'primary' },
                            { text: 'VMess', callback_data: `create_vmess_${serverId}`, style: 'primary' }
                        ],
                        [
                            { text: 'VLESS', callback_data: `create_vless_${serverId}`, style: 'primary' },
                            { text: 'Trojan', callback_data: `create_trojan_${serverId}`, style: 'primary' }
                        ],
                        [
                            { text: 'Kembali Pilih Server', callback_data: 'menu_create_main', style: 'danger' }
                        ]
                    ]
                }
            };

            const db = readDB();
            const buttonName = String(srvData.nama || serverId).split('(')[0].trim();
            const limitLabel = formatLimitLabel(srvData.limit, 'Device');
            const quotaLabel = formatQuotaLabel(srvData.quota);
            const { harga, isReseller, persen } = hitungHarga(db[chatId], srvData.harga_per_hari);
            const rpHari = rpFormat(harga);
            const rpBulan = rpFormat(harga * 30);
            const tagDiskon = isReseller ? ` <i>(👑 -${persen}%)</i>` : '';

            let textVpn = `🌀 <b>𝐏𝐈𝐋𝐈𝐇 𝐏𝐑𝐎𝐓𝐎𝐊𝐎𝐋 𝐕𝐏𝐍</b> 🌀\n`;
            textVpn += `<i>Detail server yang Anda pilih:</i>\n\n`;
            textVpn += `🌐 <b>${escapeHtml(buttonName)}</b>\n`;
            textVpn += `├ 𝐐𝐮𝐨𝐭𝐚 : <i>${quotaLabel}</i>\n`;
            textVpn += `├ 𝐋𝐢𝐦𝐢𝐭 : <b>${limitLabel}</b>\n`;
            textVpn += `└ 𝐇𝐚𝐫𝐠𝐚 : <code>Rp ${rpHari}</code>/Hr | <code>Rp ${rpBulan}</code>/30Hr${tagDiskon}\n\n`;
            textVpn += `<i>Silakan pilih layanan Premium di bawah ini:</i>`;

            editOrSend(bot, query, textVpn, optsVpn);
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // ------------------------------------------
        // MENU RENEW UTAMA (HANYA HITUNG AKUN REGULER MILIK USER)
        // ------------------------------------------
        else if (action === 'menu_renew_main') {
            const daftarServer = readServers() || [];
            if (daftarServer.length === 0) {
                return bot.answerCallbackQuery(query.id, { text: '⚠️ Belum ada data server.', show_alert: true }).catch(() => {});
            }

            const keyboard = [];
            const db = readDB();
            const userAkun = (db[chatId] && Array.isArray(db[chatId].akun))
                ? db[chatId].akun.filter((a) => a && !a.is_trial)
                : [];

            let textRenew = `🔄 <b>𝐌𝐄𝐍𝐔 𝐑𝐄𝐍𝐄𝐖 𝐀𝐊𝐔𝐍</b> 🔄\n`;
            textRenew += `<i>Pilih lokasi server tempat akun Anda berada:</i>\n\n`;

            daftarServer.forEach((srv) => {
                const jumlahAkunUser = userAkun.filter((akun) =>
                    String(akun.server_id || '') === String(srv.id) || akun.server_nama === srv.nama
                ).length;

                const srvNameRaw = String(srv.nama || srv.id).split('(')[0].trim();
                const { harga, isReseller, persen } = hitungHarga(db[chatId], srv.harga_per_hari);
                const rpHari = rpFormat(harga);
                const rpBulan = rpFormat(harga * 30);
                const tagDiskon = isReseller ? ` <i>(👑 -${persen}%)</i>` : '';

                textRenew += `🌐 <b>${escapeHtml(srvNameRaw)}</b>\n`;
                textRenew += `├ 𝐓𝐚𝐫𝐢𝐟      : <code>Rp ${rpHari}</code>/Hr | <code>Rp ${rpBulan}</code>/30Hr${tagDiskon}\n`;
                textRenew += `└ 𝐀𝐤𝐮𝐧 𝐀𝐧𝐝𝐚 : <b>${jumlahAkunUser} Akun</b>\n\n`;

                const labelAkun = jumlahAkunUser > 0 ? ` • ${jumlahAkunUser} Akun` : '';
                keyboard.push([{ text: `🌐 ${srvNameRaw}${labelAkun}`, callback_data: `pick_rnw_srv_${srv.id}`, style: 'primary' }]);
            });

            textRenew += `<i>Silakan pilih server di bawah ini untuk memperpanjang akun:</i>`;
            keyboard.push([{ text: 'Kembali ke Menu Utama', callback_data: 'cek_join_channel', style: 'danger' }]);

            editOrSend(bot, query, textRenew, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // ------------------------------------------
        // PILIH SERVER RENEW -> MUNCUL PILIHAN VPN
        // ------------------------------------------
        else if (action.startsWith('pick_rnw_srv_')) {
            const serverId = action.replace('pick_rnw_srv_', '');
            const daftarServer = readServers() || [];
            const srvData = daftarServer.find((s) => String(s.id) === String(serverId));
            if (!srvData) {
                return bot.answerCallbackQuery(query.id, { text: '❌ Server tidak ditemukan.', show_alert: true }).catch(() => {});
            }

            const optsRenew = {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: 'Renew SSH', callback_data: `renew_ssh_${serverId}`, style: 'primary' },
                            { text: 'Renew Trojan', callback_data: `renew_trojan_${serverId}`, style: 'primary' }
                        ],
                        [
                            { text: 'Renew VMess', callback_data: `renew_vmess_${serverId}`, style: 'primary' },
                            { text: 'Renew VLESS', callback_data: `renew_vless_${serverId}`, style: 'primary' }
                        ],
                        [
                            { text: 'Kembali Pilih Server', callback_data: 'menu_renew_main', style: 'danger' }
                        ]
                    ]
                }
            };

            const db = readDB();
            const buttonName = String(srvData.nama || serverId).split('(')[0].trim();
            const { harga, isReseller, persen } = hitungHarga(db[chatId], srvData.harga_per_hari);
            const rpHari = rpFormat(harga);
            const rpBulan = rpFormat(harga * 30);
            const tagDiskon = isReseller ? ` <i>(👑 -${persen}%)</i>` : '';

            let textRenewVpn = `🔄 <b>𝐏𝐈𝐋𝐈𝐇 𝐋𝐀𝐘𝐀𝐍𝐀𝐍 𝐑𝐄𝐍𝐄𝐖</b> 🔄\n`;
            textRenewVpn += `<i>Detail server yang Anda pilih:</i>\n\n`;
            textRenewVpn += `🌐 <b>${escapeHtml(buttonName)}</b>\n`;
            textRenewVpn += `└ 𝐓𝐚𝐫𝐢𝐟 : <code>Rp ${rpHari}</code>/Hr | <code>Rp ${rpBulan}</code>/30Hr${tagDiskon}\n\n`;
            textRenewVpn += `<i>Silakan pilih layanan yang ingin diperpanjang di bawah ini:</i>`;

            editOrSend(bot, query, textRenewVpn, optsRenew);
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // ------------------------------------------
        // MENU TRIAL (DENGAN INFO & STOK SERVER)
        // ------------------------------------------
        else if (action === 'menu_trial') {
            const daftarServer = readServers() || [];
            if (daftarServer.length === 0) {
                return bot.answerCallbackQuery(query.id, { text: '⚠️ Belum ada data server.', show_alert: true }).catch(() => {});
            }

            const keyboard = [];
            const db = readDB();
            const todayWIB = getTodayWIB();
            const nowMs = Date.now();

            let textTrial = `🎁 <b>𝐌𝐄𝐍𝐔 𝐓𝐑𝐈𝐀𝐋 𝐕𝐏𝐍</b> 🎁\n`;
            textTrial += `<i>Coba kecepatan server secara gratis sebelum berlangganan:</i>\n\n`;

            daftarServer.forEach((srv) => {
                let totalTerpakai = 0;
                Object.values(db).forEach((user) => {
                    if (!user || !Array.isArray(user.akun)) return;
                    user.akun.forEach((akun) => {
                        if (String(akun?.server_id || '') === String(srv.id) && !isAkunExpired(akun, todayWIB, nowMs)) {
                            totalTerpakai++;
                        }
                    });
                });

                const stokMax = Number(srv.stok_max || 20);
                const sisaStok = stokMax - totalTerpakai;
                const isFull = sisaStok <= 0;

                const durasiMenit = Number(srv.trial_menit || 30);
                const limitLabel = formatLimitLabel(srv.limit, 'IP');
                const quotaLabel = formatQuotaLabel(srv.quota);
                const srvNameRaw = String(srv.nama || srv.id).split('(')[0].trim();

                textTrial += `🌐 <b>${escapeHtml(srvNameRaw)}</b>\n`;
                textTrial += `├ 𝐏𝐫𝐨𝐭𝐨𝐤𝐨𝐥 : <i>SSH &amp; Xray</i>\n`;
                textTrial += `├ 𝐃𝐮𝐫𝐚𝐬𝐢   : <code>${durasiMenit} Menit</code> • <i>Gratis</i>\n`;
                textTrial += `├ 𝐋𝐢𝐦𝐢𝐭    : <b>${limitLabel}</b> • <i>Quota ${quotaLabel}</i>\n`;
                textTrial += `└ 𝐒𝐭𝐨𝐤     : ${isFull ? '<b><i>PENUH (FULL)</i></b>' : `<b>${sisaStok} Tersedia</b>`}\n\n`;

                if (!isFull) {
                    keyboard.push([{ text: `🌐 ${srvNameRaw}`, callback_data: `pick_trl_srv_${srv.id}`, style: 'primary' }]);
                } else {
                    keyboard.push([{ text: `❌ ${srvNameRaw} (Full)`, callback_data: 'alert_full', style: 'danger' }]);
                }
            });

            textTrial += `<i>Silakan pilih server di bawah ini untuk membuat akun trial:</i>`;
            keyboard.push([{ text: 'Kembali ke Menu Utama', callback_data: 'cek_join_channel', style: 'danger' }]);

            editOrSend(bot, query, textTrial, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // ------------------------------------------
        // PILIH SERVER TRIAL -> MUNCUL PILIHAN VPN
        // ------------------------------------------
        else if (action.startsWith('pick_trl_srv_')) {
            const serverId = action.replace('pick_trl_srv_', '');
            const daftarServer = readServers() || [];
            const srvData = daftarServer.find((s) => String(s.id) === String(serverId));
            if (!srvData) {
                return bot.answerCallbackQuery(query.id, { text: '❌ Server tidak ditemukan.', show_alert: true }).catch(() => {});
            }

            const durasiMenit = Number(srvData.trial_menit || 30);
            const optsTrial = {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: 'Trial SSH', callback_data: `exec_trial_ssh_${serverId}`, style: 'primary' },
                            { text: 'Trial VMess', callback_data: `exec_trial_vmess_${serverId}`, style: 'primary' }
                        ],
                        [
                            { text: 'Trial VLESS', callback_data: `exec_trial_vless_${serverId}`, style: 'primary' },
                            { text: 'Trial Trojan', callback_data: `exec_trial_trojan_${serverId}`, style: 'primary' }
                        ],
                        [
                            { text: 'Kembali Pilih Server', callback_data: 'menu_trial', style: 'danger' }
                        ]
                    ]
                }
            };

            const buttonName = String(srvData.nama || serverId).split('(')[0].trim();

            let textTrialVpn = `🎁 <b>𝐏𝐈𝐋𝐈𝐇 𝐋𝐀𝐘𝐀𝐍𝐀𝐍 𝐓𝐑𝐈𝐀𝐋</b> 🎁\n`;
            textTrialVpn += `<i>Detail server yang Anda pilih:</i>\n\n`;
            textTrialVpn += `🌐 <b>${escapeHtml(buttonName)}</b>\n`;
            textTrialVpn += `├ 𝐃𝐮𝐫𝐚𝐬𝐢 : <code>${durasiMenit} Menit</code>\n`;
            textTrialVpn += `└ 𝐁𝐢𝐚𝐲𝐚  : <b>Gratis</b>\n\n`;
            textTrialVpn += `<i>Silakan pilih layanan di bawah ini untuk membuat akun trial:</i>`;

            editOrSend(bot, query, textTrialVpn, optsTrial);
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // ------------------------------------------
        // DAFTAR AKUN AKTIF SAYA (AMAN UNTUK RENEW & STATISTIK)
        // ------------------------------------------
        else if (action === 'menu_list_akun') {
            const db = readDB();
            if (!db[chatId] || !Array.isArray(db[chatId].akun) || db[chatId].akun.length === 0) {
                bot.answerCallbackQuery(query.id).catch(() => {});
                return editOrSend(bot, query, `❌ <b>Tidak Ada Data</b>\n\nAnda belum pernah membuat akun VPN melalui bot ini.`, {
                    parse_mode: 'HTML',
                    reply_markup: { inline_keyboard: [[{ text: '🔙 KEMBALI KE MENU UTAMA', callback_data: 'cek_join_channel' }]] }
                });
            }

            const todayWIB = getTodayWIB();
            const nowMs = Date.now();

            // Simpan indeks asli di users.json tanpa menghapus akun reguler expired (agar Renew & Statistik tetap utuh)
            const semuaAkun = db[chatId].akun.map((akun, dbIdx) => ({ akun, dbIdx })).filter(({ akun }) => !!akun);
            const akunAktif = semuaAkun.filter(({ akun }) => !isAkunExpired(akun, todayWIB, nowMs));
            const expiredRegulerCount = semuaAkun.filter(({ akun }) => !akun.is_trial && isAkunExpired(akun, todayWIB, nowMs)).length;

            if (akunAktif.length === 0) {
                bot.answerCallbackQuery(query.id).catch(() => {});
                const extraNote = expiredRegulerCount > 0
                    ? `\n\n<i>Anda memiliki ${expiredRegulerCount} akun expired yang masih dapat diperpanjang/dibuat ulang lewat menu Renew Akun.</i>`
                    : '';
                const navRow = expiredRegulerCount > 0
                    ? [
                        { text: '🔄 Renew Akun', callback_data: 'menu_renew_main', style: 'success' },
                        { text: '🔙 Menu Utama', callback_data: 'cek_join_channel', style: 'danger' }
                    ]
                    : [{ text: '🔙 KEMBALI KE MENU UTAMA', callback_data: 'cek_join_channel', style: 'danger' }];

                return editOrSend(bot, query, `❌ <b>Tidak Ada Akun Aktif</b>\n\nSaat ini tidak ada akun aktif di daftar Anda.${extraNote}`, {
                    parse_mode: 'HTML',
                    reply_markup: { inline_keyboard: [navRow] }
                });
            }

            // Kelompokkan akun aktif berdasarkan nama server (urutan terbaru di atas)
            const groupedAkun = {};
            [...akunAktif].reverse().forEach(({ akun, dbIdx }) => {
                const serverName = akun.server_nama ? String(akun.server_nama).split('(')[0].trim() : 'Server Lainnya';
                if (!groupedAkun[serverName]) groupedAkun[serverName] = [];
                groupedAkun[serverName].push({ akun, dbIdx });
            });

            let listText = `<b>[ 📋 DAFTAR AKUN AKTIF ANDA ]</b>\n\n`;
            const keyboard = [];

            Object.entries(groupedAkun).forEach(([serverName, items]) => {
                listText += `🌐 <b>${escapeHtml(serverName)}</b>\n`;
                items.forEach(({ akun, dbIdx }, idx) => {
                    const trialTag = akun.is_trial ? '[TRIAL] ' : '';
                    const expShort = akun.is_trial
                        ? (akun.expired || `${akun.trial_menit || 30} Menit`)
                        : String(akun.expired || '-').slice(0, 10);
                    const prefix = idx === items.length - 1 ? '└' : '├';

                    listText += `${prefix} ${trialTag}${escapeHtml(akun.jenis)} - <code>${escapeHtml(akun.username)}</code> <i>(${escapeHtml(expShort)})</i>\n`;
                    keyboard.push([{
                        text: `${trialTag}${akun.jenis} - ${akun.username}`,
                        callback_data: `view_akun_${dbIdx}`,
                        style: 'primary'
                    }]);
                });
                listText += `\n`;
            });

            if (expiredRegulerCount > 0) {
                listText += `<i>💡 ${expiredRegulerCount} akun expired disembunyikan (bisa diperpanjang di menu Renew).</i>\n`;
            }
            listText += `<i>Klik salah satu akun di bawah untuk melihat detail &amp; usage kuota terbaru:</i>`;
            keyboard.push([{ text: 'Kembali ke Menu Utama', callback_data: 'cek_join_channel', style: 'danger' }]);

            editOrSend(bot, query, listText, {
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: keyboard }
            });
            return bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // ------------------------------------------
        // MELIHAT DETAIL AKUN + USAGE QUOTA REAL-TIME DARI VPS
        // ------------------------------------------
        else if (action.startsWith('view_akun_')) {
            const index = parseInt(action.replace('view_akun_', ''), 10);
            const db = readDB();

            if (!Number.isInteger(index) || !db[chatId] || !Array.isArray(db[chatId].akun) || !db[chatId].akun[index]) {
                return bot.answerCallbackQuery(query.id, { text: '❌ Akun tidak ditemukan.', show_alert: true }).catch(() => {});
            }

            const akun = db[chatId].akun[index];
            const todayWIB = getTodayWIB();
            const nowMs = Date.now();

            if (isAkunExpired(akun, todayWIB, nowMs)) {
                bot.answerCallbackQuery(query.id, { text: '⚠️ Masa aktif akun ini sudah habis.', show_alert: true }).catch(() => {});
                const navButtons = akun.is_trial
                    ? [[{ text: 'Buat Akun Baru', callback_data: 'menu_create_main', style: 'success' }], [{ text: '🔙 Kembali', callback_data: 'menu_list_akun', style: 'danger' }]]
                    : [[{ text: '🔄 Renew Akun', callback_data: 'menu_renew_main', style: 'success' }, { text: '🔙 Kembali', callback_data: 'menu_list_akun', style: 'danger' }]];

                return editOrSend(
                    bot,
                    query,
                    `❌ <b>Akun Kadaluwarsa</b>\n\nAkun <code>${escapeHtml(akun.username)}</code> sudah melewati masa aktif.`,
                    { parse_mode: 'HTML', reply_markup: { inline_keyboard: navButtons } }
                );
            }

            bot.answerCallbackQuery(query.id).catch(() => {});

            const daftarServer = readServers() || [];
            const serverData = daftarServer.find(
                (s) => String(s.id) === String(akun.server_id) || s.nama === akun.server_nama
            );
            const fallbackServer = serverData || {
                id: akun.server_id || '-',
                nama: akun.server_nama || '-',
                domain: akun.detail?.domain || '-',
                limit: akun.limit_ip ?? 1,
                quota: akun.limit_quota_gb ?? 0
            };

            // Tampilkan loading singkat saat menarik pemakaian kuota langsung dari VPS
            if (serverData && typeof runRemoteBash === 'function') {
                await editOrSend(
                    bot,
                    query,
                    `⏳ <i>Mengambil detail &amp; pemakaian kuota terbaru untuk <code>${escapeHtml(akun.username)}</code>...</i>`,
                    { parse_mode: 'HTML' }
                );
            }

            let liveStats = null;
            if (serverData && typeof runRemoteBash === 'function') {
                liveStats = await fetchUsageQuota(akun.jenis, akun.username, serverData, runRemoteBash);
            }

            // Sinkronkan data live dari server ke users.json (re-read DB agar anti race condition)
            if (liveStats && liveStats.status === true) {
                const freshDb = readDB();
                const target = freshDb[chatId]?.akun?.[index];
                if (target && target.username === akun.username) {
                    let changed = false;
                    if (!target.is_trial && liveStats.expired && /^\d{4}-\d{2}-\d{2}$/.test(liveStats.expired) && target.expired !== liveStats.expired) {
                        target.expired = liveStats.expired;
                        changed = true;
                    }
                    if (target.detail && typeof target.detail === 'object') {
                        target.detail.quota_limit = liveStats.quota_limit;
                        target.detail.quota_used = liveStats.quota_used;
                        target.detail.ip_limit = liveStats.ip_limit;
                        target.detail.locked = liveStats.locked;
                        if (!target.is_trial && liveStats.expired) target.detail.expired = liveStats.expired;
                        changed = true;
                    }
                    if (changed) writeDB(freshDb);
                }
            }

            const mergedDetail = {
                ...(akun.detail || {}),
                ...(liveStats && liveStats.status === true ? liveStats : {}),
                username: akun.username,
                expired: (!akun.is_trial && liveStats?.expired) ? liveStats.expired : akun.expired
            };

            let detailText = '';
            if (akun.detail) {
                detailText = formatDetailAkun(akun.jenis, fallbackServer, mergedDetail, null, !!akun.is_trial);
            } else {
                const tglBuat = akun.dibuat_pada
                    ? new Date(akun.dibuat_pada).toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' })
                    : 'Tidak diketahui';
                const usageStr = liveStats
                    ? (liveStats.quota_limit > 0
                        ? `${formatBytes(liveStats.quota_used)} / ${formatBytes(liveStats.quota_limit)}`
                        : `${formatBytes(liveStats.quota_used)} (Unlimited)`)
                    : '-';

                detailText = `<b>[ 📄 DETAIL AKUN ]</b>\n━━━━━━━━━━━━━━━━━━━\n`;
                detailText += `📌 <b>Layanan</b> : ${escapeHtml(akun.jenis)} ${akun.is_trial ? '<b>(TRIAL)</b>' : ''}\n`;
                detailText += `👤 <b>Username</b>: <code>${escapeHtml(akun.username)}</code>\n`;
                if (akun.server_nama) detailText += `🌐 <b>Server</b>  : ${escapeHtml(akun.server_nama)}\n`;
                detailText += `📊 <b>Usage</b>   : <b>${escapeHtml(usageStr)}</b>\n`;
                detailText += `📅 <b>Dibuat</b>  : ${escapeHtml(tglBuat)}\n`;
                detailText += `⏳ <b>Expired</b> : <b>${escapeHtml(mergedDetail.expired || '-')}</b>\n━━━━━━━━━━━━━━━━━━━\n`;
                detailText += `<i>*Akun ini dibuat sebelum pembaruan sistem, silakan cek pesan awal untuk payload.</i>`;
            }

            const detailButtons = [
                [
                    { text: '🔄 Refresh Kuota', callback_data: `view_akun_${index}`, style: 'primary' },
                    { text: '🔙 Kembali', callback_data: 'menu_list_akun', style: 'danger' }
                ]
            ];

            bot.editMessageText(detailText, {
                chat_id: chatId,
                message_id: query.message.message_id,
                parse_mode: 'HTML',
                disable_web_page_preview: true,
                reply_markup: { inline_keyboard: detailButtons }
            }).catch((err) => {
                if (String(err?.message || '').includes('message is not modified')) return;
                bot.sendMessage(chatId, detailText, {
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    reply_markup: { inline_keyboard: detailButtons }
                }).catch(() => {});
            });
        }
    });
};
