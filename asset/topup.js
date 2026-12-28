const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

// ==========================================
// KONFIGURASI MIDTRANS & PENGATURAN (DARI .ENV)
// ==========================================
const MIDTRANS_SERVER_KEY = String(process.env.MIDTRANS_SERVER_KEY || '').trim();
const MIDTRANS_IS_PRODUCTION = String(process.env.MIDTRANS_IS_PRODUCTION || 'false').trim().toLowerCase() === 'true';
const MIDTRANS_BASE_URL = MIDTRANS_IS_PRODUCTION
    ? 'https://api.midtrans.com'
    : 'https://api.sandbox.midtrans.com';
const MIDTRANS_QRIS_ACQUIRER = String(process.env.MIDTRANS_QRIS_ACQUIRER || 'gopay').trim();
const PAYMENT_MODE = String(process.env.PAYMENT_MODE || (MIDTRANS_SERVER_KEY ? 'midtrans' : 'manual')).trim().toLowerCase();
const QRIS_MANUAL_IMAGE = process.env.QRIS_MANUAL_IMAGE || path.join(__dirname, 'qris_manual.png');
const manualPending = {}; // chatId -> {amount, trxId}
const qrisReplacePending = new Set(); // admin yang sedang mengganti QRIS manual
function ensureQrisImage() {
    if (!fs.existsSync(QRIS_MANUAL_IMAGE)) {
        try { fs.writeFileSync(QRIS_MANUAL_IMAGE, Buffer.from(require('./qris_default.js'), 'base64')); } catch {}
    }
    return fs.existsSync(QRIS_MANUAL_IMAGE);
}
const MIN_TOPUP = Number(process.env.TOPUP_MIN || 1000);
const MAX_TOPUP = Number(process.env.TOPUP_MAX || 100000);
const INVOICE_DURATION_MS = 5 * 60 * 1000; // 5 menit
const FETCH_TIMEOUT_MS = 15000;            // Timeout request API 15 detik

const ADMIN_IDS = String(process.env.ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
const ADMIN_CONTACT_URL = 'https://t.me/AcilOffcial';
const topupStatusPath = path.resolve('./asset/topup_status.json');

const QR_BG_URL = 'https://i.ibb.co/WvmJJZvp/bg-template.png';
const QR_BG_PATH = path.join(__dirname, 'qris_bg.png');
const dbPath = path.join(__dirname, 'users.json');
const CHANNEL_USERNAME = process.env.CHANNEL_ID || '@AcilTestimoni';

let cachedBgBuffer = null;

function isAdmin(uid) {
    return ADMIN_IDS.some((id) => String(id) === String(uid));
}

function isTopupMaintenance() {
    try {
        if (!fs.existsSync(topupStatusPath)) return false;
        const data = JSON.parse(fs.readFileSync(topupStatusPath, 'utf8'));
        return Boolean(data && data.maintenance);
    } catch {
        return false;
    }
}

function getTopupMaintenanceNotice() {
    return {
        text:
            `🛠️ <b>TOP UP OTOMATIS SEDANG MAINTENANCE</b>\n` +
            `<blockquote>` +
            `Mohon maaf, layanan <b>Top Up Otomatis (QRIS)</b> sedang ditutup sementara untuk pemeliharaan sistem.\n\n` +
            `Silakan lakukan <b>Top Up Manual</b> dengan menghubungi Admin melalui tombol di bawah ini.` +
            `</blockquote>`,
        opts: {
            parse_mode: 'HTML',
            reply_markup: {
                inline_keyboard: [
                    [{ text: '👤 Top Up Manual (Hubungi Admin)', url: ADMIN_CONTACT_URL, style: 'primary' }]
                ]
            }
        }
    };
}

function getMidtransAuthHeader() {
    return `Basic ${Buffer.from(`${MIDTRANS_SERVER_KEY}:`).toString('base64')}`;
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

function rpFormat(num) {
    const n = Number(num || 0);
    if (!Number.isFinite(n)) return '0';
    return new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0 }).format(n);
}

async function fetchJsonSafe(url, options = {}) {
    const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    const rawText = await response.text();
    let data = null;
    try {
        data = JSON.parse(rawText);
    } catch {
        throw new Error(`Respon server pembayaran tidak valid (HTTP ${response.status}).`);
    }
    if (!response.ok && data && !data.status_message && !data.message) {
        throw new Error(`Server pembayaran menolak permintaan (HTTP ${response.status}).`);
    }
    return data;
}

function isTrxAlreadyClaimedGlobally(db, trxId) {
    for (const userData of Object.values(db)) {
        if (userData && Array.isArray(userData.claimed_trx) && userData.claimed_trx.includes(trxId)) {
            return true;
        }
    }
    return false;
}

const topupSessions = {};
const activeMonitors = {};
const processingTrx = new Set();
const activeInvoices = {};
const creatingInvoice = new Set();

async function generateCustomQris(qrUrl) {
    if (!cachedBgBuffer) {
        if (fs.existsSync(QR_BG_PATH)) {
            cachedBgBuffer = fs.readFileSync(QR_BG_PATH);
        } else {
            const bgRes = await fetch(QR_BG_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
            if (!bgRes.ok) throw new Error('Gagal unduh background QRIS');
            cachedBgBuffer = Buffer.from(await bgRes.arrayBuffer());
            fs.writeFileSync(QR_BG_PATH, cachedBgBuffer);
        }
    }

    const qrRes = await fetch(qrUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!qrRes.ok) throw new Error('Gagal unduh QRIS Midtrans');
    const qrBuffer = Buffer.from(await qrRes.arrayBuffer());

    const bgMeta = await sharp(cachedBgBuffer).metadata();
    const bgWidth = bgMeta.width || 1000;
    const bgHeight = bgMeta.height || 1000;

    const qrSize = Math.round(bgWidth * 0.48);
    const qrLeft = Math.round((bgWidth - qrSize) / 2);
    const qrTop = Math.round(bgHeight * 0.375);

    const resizedQr = await sharp(qrBuffer)
        .resize(qrSize, qrSize, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
        .png()
        .toBuffer();

    return await sharp(cachedBgBuffer)
        .composite([{ input: resizedQr, left: qrLeft, top: qrTop, blend: 'multiply' }])
        .jpeg({ quality: 92 })
        .toBuffer();
}

module.exports = (bot) => {
    if (!MIDTRANS_SERVER_KEY) {
        console.warn('⚠️ [TOPUP] MIDTRANS_SERVER_KEY belum diatur di .env — fitur Top Up QRIS dinonaktifkan sementara.');
    }

    // Tangkap /cancel dari index.js
    bot.on('cancel_input', (chatId, status) => {
        if (topupSessions[chatId]) {
            delete topupSessions[chatId];
            status.cancelled = true;
        }
    });

    // /qrismanual (admin): ganti gambar QRIS manual dengan mengirim foto baru
    bot.onText(/\/qrismanual/, (msg) => {
        const chatId = msg.chat.id;
        if (!isAdmin(chatId)) return;
        qrisReplacePending.add(chatId);
        bot.sendMessage(chatId, 'Kirim <b>foto gambar QRIS baru</b> sekarang, akan langsung menggantikan QRIS manual yang dipakai bot.', { parse_mode: 'HTML' }).catch(() => {});
    });

    // Bukti transfer top up manual -> teruskan ke admin
    bot.on('photo', async (msg) => {
        const chatId = msg.chat.id;
        if (qrisReplacePending.has(chatId) && isAdmin(chatId)) {
            qrisReplacePending.delete(chatId);
            try {
                const fileId = msg.photo[msg.photo.length - 1].file_id;
                const link = await bot.getFileLink(fileId);
                const res = await fetch(link);
                fs.writeFileSync(QRIS_MANUAL_IMAGE, Buffer.from(await res.arrayBuffer()));
                bot.sendMessage(chatId, '✅ Gambar QRIS manual sudah diganti dan langsung dipakai untuk top up berikutnya.').catch(() => {});
            } catch (e) {
                bot.sendMessage(chatId, `❌ Gagal mengganti QRIS: ${escapeHtml(e.message)}`).catch(() => {});
            }
            return;
        }
        const pending = manualPending[chatId];
        if (!pending || PAYMENT_MODE !== 'manual') return;
        const photo = msg.photo[msg.photo.length - 1];
        for (const adminId of ADMIN_IDS) {
            await bot.sendPhoto(adminId, photo.file_id, {
                caption: `🧾 <b>BUKTI TOP UP MANUAL</b>\nUser: <code>${chatId}</code> @${escapeHtml(msg.from?.username || '-')}\nID: <code>${pending.trxId}</code>\nNominal: <b>Rp ${rpFormat(pending.amount)}</b>`,
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [[
                    { text: '✅ Setujui', callback_data: `manual_ok_${chatId}_${pending.amount}_${pending.trxId}` },
                    { text: '❌ Tolak', callback_data: `manual_no_${chatId}_${pending.trxId}` },
                ]] },
            }).catch(() => {});
        }
        bot.sendMessage(chatId, '✅ Bukti diterima, menunggu persetujuan admin.').catch(() => {});
    });

    bot.on('callback_query', async (query) => {
        const data = String(query.data || '');
        if ((data.startsWith('manual_ok_') || data.startsWith('manual_no_')) && isAdmin(query.from.id)) {
            const parts = data.split('_');
            const targetId = parts[2];
            if (data.startsWith('manual_ok_')) {
                const amount = Number(parts[3]) || 0;
                const db = readDB();
                if (!db[targetId]) db[targetId] = { saldo: 0, akun: [] };
                db[targetId].saldo = Number(db[targetId].saldo || 0) + amount;
                writeDB(db);
                delete manualPending[targetId];
                bot.sendMessage(targetId, `✅ Top up manual <b>Rp ${rpFormat(amount)}</b> disetujui. Saldo sekarang <b>Rp ${rpFormat(db[targetId].saldo)}</b>.`, { parse_mode: 'HTML' }).catch(() => {});
                bot.answerCallbackQuery(query.id, { text: 'Disetujui, saldo masuk.' }).catch(() => {});
            } else {
                delete manualPending[targetId];
                bot.sendMessage(targetId, '❌ Top up manual ditolak admin. Hubungi admin bila merasa sudah membayar.').catch(() => {});
                bot.answerCallbackQuery(query.id, { text: 'Ditolak.' }).catch(() => {});
            }
            return;
        }
    });

    bot.on('callback_query', async (query) => {
        if (!query.message) return;

        const chatId = query.message.chat.id;
        const action = String(query.data || '');

        if (action === 'menu_topup') {
            if (isTopupMaintenance() && !isAdmin(chatId)) {
                bot.answerCallbackQuery(query.id, {
                    text: '🛠️ Top Up Otomatis sedang maintenance. Silakan Top Up Manual ke Admin.',
                    show_alert: true
                }).catch(() => {});
                const notice = getTopupMaintenanceNotice();
                return bot.sendMessage(chatId, notice.text, notice.opts).catch(() => {});
            }

            if (PAYMENT_MODE !== 'manual' && !MIDTRANS_SERVER_KEY) {
                return bot.answerCallbackQuery(query.id, {
                    text: '❌ Layanan Top Up QRIS sedang tidak tersedia. Hubungi Admin.',
                    show_alert: true
                }).catch(() => {});
            }
            if (PAYMENT_MODE === 'manual' && !ensureQrisImage()) {
                return bot.answerCallbackQuery(query.id, {
                    text: '❌ Gambar QRIS manual belum diupload admin. Hubungi Admin.',
                    show_alert: true
                }).catch(() => {});
            }

            const db = readDB();
            if (!db[chatId]) {
                bot.answerCallbackQuery(query.id).catch(() => {});
                return bot.sendMessage(chatId, '❌ Anda belum terdaftar. Silakan ketik /start terlebih dahulu.').catch(() => {});
            }

            if (creatingInvoice.has(chatId)) {
                return bot.answerCallbackQuery(query.id, { text: 'Sedang membuat tagihan, harap tunggu...' }).catch(() => {});
            }

            const existing = activeInvoices[chatId];
            if (existing && Date.now() < existing.expiresAt) {
                const sisaDetik = Math.max(1, Math.ceil((existing.expiresAt - Date.now()) / 1000));
                const menit = Math.floor(sisaDetik / 60);
                const detik = sisaDetik % 60;

                const textUlang =
                    `⚠️ <b>ANDA MASIH MEMILIKI TAGIHAN AKTIF!</b>\n` +
                    `<blockquote>` +
                    `├ 🧾 ID Tagihan : <code>${escapeHtml(existing.trxId)}</code>\n` +
                    `├ 💵 Nominal    : <b>Rp ${rpFormat(existing.totalAmount)}</b>\n` +
                    `└ ⏳ Sisa Waktu : <b>${menit} menit ${detik} detik</b>` +
                    `</blockquote>\n\n` +
                    `<i>Selesaikan pembayaran di atas atau tunggu hingga hangus sebelum membuat tagihan baru.</i>`;

                try {
                    const sentUlang = await bot.sendPhoto(chatId, existing.photoPayload, {
                        caption: textUlang,
                        parse_mode: 'HTML',
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: 'Cek Status Manual', callback_data: `cek_topup_${existing.trxId}`, style: 'success' }],
                                [{ text: 'Buka Halaman Pembayaran', url: existing.payUrl, style: 'primary' }]
                            ]
                        }
                    }, existing.fileOptions);

                    bot.deleteMessage(chatId, existing.messageId).catch(() => {});
                    existing.messageId = sentUlang.message_id;
                } catch {
                    bot.sendMessage(chatId, textUlang, { parse_mode: 'HTML' }).catch(() => {});
                }

                return bot.answerCallbackQuery(query.id, { text: 'Masih ada tagihan yang belum dibayar!' }).catch(() => {});
            }

            topupSessions[chatId] = { step: 1 };
            const optsTopup = {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [[{ text: 'Batalkan', callback_data: 'cancel_topup', style: 'danger' }]]
                }
            };
            bot.sendMessage(
                chatId,
                `<b>[ 💰 TOP UP SALDO ]</b>\n\nSilakan ketik <b>Nominal Top Up</b> dalam Rupiah.\n<i>(Ketik angkanya saja, minimal Rp ${rpFormat(MIN_TOPUP)} - maksimal Rp ${rpFormat(MAX_TOPUP)}. Contoh: 15000)</i>:`,
                optsTopup
            ).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // Cek Status Manual
        else if (action.startsWith('cek_topup_')) {
            const trxId = action.replace('cek_topup_', '').trim();
            if (!trxId || !/^[a-zA-Z0-9_-]{4,64}$/.test(trxId)) {
                return bot.answerCallbackQuery(query.id, { text: 'ID transaksi tidak valid.', show_alert: true }).catch(() => {});
            }
            bot.answerCallbackQuery(query.id, { text: 'Mengecek status pembayaran...' }).catch(() => {});
            await cekStatusPembayaran(bot, chatId, trxId, false, query.message.message_id);
        }

        // Batalkan Input Top Up
        else if (action === 'cancel_topup') {
            if (topupSessions[chatId]) {
                delete topupSessions[chatId];
                bot.editMessageText('❌ <b>Top Up dibatalkan.</b>', {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: 'HTML'
                }).catch(() => {});
                return bot.answerCallbackQuery(query.id).catch(() => {});
            }
            return bot.answerCallbackQuery(query.id, { text: 'Sesi top up sudah tidak aktif.' }).catch(() => {});
        }
    });

    bot.on('message', async (msg) => {
        const chatId = msg.chat.id;
        const text = msg.text;

        if (!text || text.startsWith('/') || !topupSessions[chatId]) return;

        const session = topupSessions[chatId];

        if (session.step === 1) {
            if (isTopupMaintenance() && !isAdmin(chatId)) {
                delete topupSessions[chatId];
                const notice = getTopupMaintenanceNotice();
                return bot.sendMessage(chatId, notice.text, notice.opts).catch(() => {});
            }

            const cleanInput = text.trim();
            if (!/^\d+$/.test(cleanInput)) {
                return bot.sendMessage(
                    chatId,
                    `❌ Harap ketik angkanya saja tanpa titik, koma, atau huruf.\nContoh: <code>15000</code>`,
                    { parse_mode: 'HTML' }
                ).catch(() => {});
            }

            const amount = parseInt(cleanInput, 10);
            if (!Number.isFinite(amount) || amount < MIN_TOPUP || amount > MAX_TOPUP) {
                return bot.sendMessage(
                    chatId,
                    `❌ Nominal tidak valid. Minimal Rp ${rpFormat(MIN_TOPUP)} dan maksimal Rp ${rpFormat(MAX_TOPUP)}.\nSilakan ulangi:`
                ).catch(() => {});
            }

            if (PAYMENT_MODE === 'manual') {
                delete topupSessions[chatId];
                const trxId = `MANUAL-${chatId}-${Math.floor(100000 + Math.random() * 900000)}`;
                manualPending[chatId] = { amount, trxId };
                return bot.sendPhoto(chatId, QRIS_MANUAL_IMAGE, {
                    caption:
                        `💰 <b>TOP UP MANUAL (QRIS)</b>\n` +
                        `<blockquote>🧾 ID: <code>${trxId}</code>\n💵 Nominal: <b>Rp ${rpFormat(amount)}</b></blockquote>\n` +
                        `Scan QRIS di atas, bayar <b>persis Rp ${rpFormat(amount)}</b>, lalu <b>kirim foto bukti transfer</b> di chat ini. Saldo masuk setelah admin menyetujui.`,
                    parse_mode: 'HTML',
                }).catch(() => bot.sendMessage(chatId, '❌ Gagal mengirim gambar QRIS. Hubungi Admin.').catch(() => {}));
            }
            if (!MIDTRANS_SERVER_KEY) {
                delete topupSessions[chatId];
                return bot.sendMessage(chatId, '❌ Layanan Top Up QRIS belum dikonfigurasi. Hubungi Admin.').catch(() => {});
            }

            delete topupSessions[chatId];
            if (creatingInvoice.has(chatId) || (activeInvoices[chatId] && Date.now() < activeInvoices[chatId].expiresAt)) return;
            creatingInvoice.add(chatId);

            let loading;
            try {
                loading = await bot.sendMessage(chatId, '⏳ <i>Menghubungkan ke Midtrans, membuat QRIS...</i>', { parse_mode: 'HTML' });

                const randomID = Math.floor(100000 + Math.random() * 900000);
                const trxId = `TOPUP-${chatId}-${randomID}`;
                const expiryMinutes = Math.max(1, Math.round(INVOICE_DURATION_MS / 60000));

                const res = await fetchJsonSafe(`${MIDTRANS_BASE_URL}/v2/charge`, {
                    method: 'POST',
                    headers: {
                        'Accept': 'application/json',
                        'Content-Type': 'application/json',
                        'Authorization': getMidtransAuthHeader()
                    },
                    body: JSON.stringify({
                        payment_type: 'qris',
                        transaction_details: {
                            order_id: trxId,
                            gross_amount: amount
                        },
                        qris: {
                            acquirer: MIDTRANS_QRIS_ACQUIRER
                        },
                        custom_expiry: {
                            expiry_duration: expiryMinutes,
                            unit: 'minute'
                        }
                    })
                });

                const actions = Array.isArray(res?.actions) ? res.actions : [];
                const qrAction = actions.find((a) => a.name === 'generate-qr-code')
                    || actions.find((a) => a.name === 'generate-qr-code-v2');
                const qrUrl = qrAction?.url || '';
                const payUrl = actions.find((a) => a.name === 'generate-qr-code-v2')?.url || qrUrl;

                if (res && res.status_code === '201' && qrUrl) {
                    const expiresAt = Date.now() + INVOICE_DURATION_MS;
                    const waktuHangus = new Date(expiresAt).toLocaleTimeString('id-ID', {
                        timeZone: 'Asia/Jakarta',
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit'
                    }) + ' WIB';

                    const orderId = res.order_id || trxId;
                    const totalAmount = Number(res.gross_amount || amount);
                    const textInvoice =
                        `💰 <b>TAGIHAN TOP UP (QRIS)</b>\n━━━━━━━━━━━━━━━━━━━\n` +
                        `🧾 ID Tagihan : <code>${escapeHtml(orderId)}</code>\n` +
                        `💵 Nominal    : <b>Rp ${rpFormat(totalAmount)}</b>\n` +
                        `⏳ Berlaku s/d: ${waktuHangus} (5 Menit)\n━━━━━━━━━━━━━━━━━━━\n` +
                        `Silakan scan QR di atas atau klik tautan <b>Buka Halaman Pembayaran</b>.\n\n` +
                        `🔄 <i>Sistem kami sedang memantau pembayaran ini secara otomatis. Saldo akan masuk setelah Anda berhasil transfer.</i>`;

                    let photoPayload = qrUrl;
                    let fileOptions = {};
                    try {
                        photoPayload = await generateCustomQris(qrUrl);
                        fileOptions = { filename: 'qris.jpg', contentType: 'image/jpeg' };
                    } catch (e) {
                        console.error('[QRIS BG ERROR]:', e.message);
                    }

                    const sentMsg = await bot.sendPhoto(chatId, photoPayload, {
                        caption: textInvoice,
                        parse_mode: 'HTML',
                        reply_markup: {
                            inline_keyboard: [
                                [{ text: 'Cek Status Manual', callback_data: `cek_topup_${orderId}`, style: 'success' }],
                                [{ text: 'Buka Halaman Pembayaran', url: payUrl, style: 'primary' }]
                            ]
                        }
                    }, fileOptions);

                    activeInvoices[chatId] = {
                        trxId: orderId,
                        totalAmount,
                        payUrl,
                        photoPayload,
                        fileOptions,
                        expiresAt,
                        messageId: sentMsg.message_id
                    };

                    bot.deleteMessage(chatId, loading.message_id).catch(() => {});

                    // Jalankan pemantauan real-time
                    mulaiPantauPembayaran(bot, chatId, orderId, expiresAt);
                } else {
                    const errMsg = escapeHtml(res?.status_message || res?.message || 'Gagal membuat tagihan QRIS.');
                    bot.editMessageText(`❌ <b>Gagal membuat tagihan QRIS:</b>\n${errMsg}`, {
                        chat_id: chatId,
                        message_id: loading.message_id,
                        parse_mode: 'HTML'
                    }).catch(() => {});
                }
            } catch (error) {
                const errMsg = escapeHtml(error?.message || error);
                if (loading) {
                    bot.editMessageText(`❌ <b>Error:</b> ${errMsg}`, {
                        chat_id: chatId,
                        message_id: loading.message_id,
                        parse_mode: 'HTML'
                    }).catch(() => {});
                } else {
                    bot.sendMessage(chatId, `❌ <b>Error:</b> ${errMsg}`, { parse_mode: 'HTML' }).catch(() => {});
                }
            } finally {
                creatingInvoice.delete(chatId);
            }
        }
    });
};

// ==========================================
// FUNGSI INTI KEAMANAN & CEK STATUS
// ==========================================
async function cekStatusPembayaran(bot, chatId, trxId, isAutoMode, fallbackMsgId = null) {
    if (!MIDTRANS_SERVER_KEY) return { stopMonitor: true };

    if (processingTrx.has(trxId)) {
        if (!isAutoMode) {
            bot.sendMessage(chatId, '⏳ <i>Sedang mengecek status transaksi ini, harap tunggu...</i>', { parse_mode: 'HTML' }).catch(() => {});
        }
        return { stopMonitor: false };
    }
    processingTrx.add(trxId);

    try {
        // KEAMANAN 1: Cek apakah trxId sudah pernah diklaim (oleh user ini maupun user lain)
        const db = readDB();
        if (!db[chatId]) return { stopMonitor: true };

        if (isTrxAlreadyClaimedGlobally(db, trxId)) {
            if (fallbackMsgId) bot.deleteMessage(chatId, fallbackMsgId).catch(() => {});
            if (isAutoMode) return { stopMonitor: true };
            return bot.sendMessage(
                chatId,
                `⚠️ <b>Saldo Sudah Masuk!</b>\nID Tagihan <code>${escapeHtml(trxId)}</code> ini telah berhasil diklaim sebelumnya.`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }

        // Panggil API Midtrans dengan timeout
        const res = await fetchJsonSafe(`${MIDTRANS_BASE_URL}/v2/${encodeURIComponent(trxId)}/status`, {
            method: 'GET',
            headers: {
                'Accept': 'application/json',
                'Authorization': getMidtransAuthHeader()
            }
        });

        if (res && res.transaction_status) {
            const status = String(res.transaction_status).toLowerCase();

            if (status === 'settlement' || (status === 'capture' && (!res.fraud_status || res.fraud_status === 'accept'))) {
                // KEAMANAN 2: Verifikasi kepemilikan transaksi
                if (res.order_id && !String(res.order_id).startsWith(`TOPUP-${chatId}-`)) {
                    return { stopMonitor: true };
                }

                // KEAMANAN 3: Pastikan nominal berupa angka valid > 0
                const amountAdded = Number(res.gross_amount);
                if (!Number.isFinite(amountAdded) || amountAdded <= 0) {
                    return { stopMonitor: false };
                }

                // KEAMANAN 4 (Race Condition): Re-read DB persis sebelum menambah saldo
                const freshDb = readDB();
                if (!freshDb[chatId]) return { stopMonitor: true };
                if (!Array.isArray(freshDb[chatId].claimed_trx)) freshDb[chatId].claimed_trx = [];

                if (isTrxAlreadyClaimedGlobally(freshDb, trxId)) {
                    if (isAutoMode) return { stopMonitor: true };
                    return bot.sendMessage(chatId, '⚠️ Terdeteksi aksi ganda. Saldo sudah diproses.').catch(() => {});
                }

                freshDb[chatId].saldo = Number(freshDb[chatId].saldo || 0) + amountAdded;
                freshDb[chatId].claimed_trx.push(trxId);
                writeDB(freshDb);

                const saldoBaru = `Rp ${rpFormat(freshDb[chatId].saldo)}`;
                const nominalStr = rpFormat(amountAdded);

                const pesanSukses =
                    `<b>Top Up Saldo Berhasil</b>\n` +
                    `<blockquote>` +
                    `├ ID Transaksi : <code>${escapeHtml(trxId)}</code>\n` +
                    `├ Nominal      : <b>Rp ${nominalStr}</b>\n` +
                    `└ Total Saldo  : <b>${saldoBaru}</b>` +
                    `</blockquote>\n\n` +
                    `Pembayaran Anda telah kami terima dan saldo sudah otomatis masuk ke akun. Terima kasih telah bertransaksi.`;

                bot.sendMessage(chatId, pesanSukses, {
                    parse_mode: 'HTML',
                    reply_markup: {
                        inline_keyboard: [
                            [{ text: 'Kembali ke Menu Utama', callback_data: 'cek_join_channel', style: 'primary' }]
                        ]
                    }
                }).catch(() => {});

                const rawUser = String(freshDb[chatId].username || `User ${String(chatId).slice(-4)}`).replace(/[<>&]/g, '');
                const displayUser = rawUser.includes(' ') ? rawUser : `@${rawUser}`;
                const waktuWIB = new Date().toLocaleString('id-ID', {
                    timeZone: 'Asia/Jakarta',
                    dateStyle: 'short',
                    timeStyle: 'short'
                }) + ' WIB';

                const notifChannel =
                    `<b>Top Up Saldo Berhasil</b>\n` +
                    `<blockquote>` +
                    `├ User    : ${displayUser}\n` +
                    `├ Nominal : <b>Rp ${nominalStr}</b>\n` +
                    `├ Saldo   : <b>${saldoBaru}</b>\n` +
                    `├ Metode  : QRIS Otomatis\n` +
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

                const invoiceMsgId = (activeInvoices[chatId]?.trxId === trxId)
                    ? activeInvoices[chatId].messageId
                    : fallbackMsgId;

                if (invoiceMsgId) bot.deleteMessage(chatId, invoiceMsgId).catch(() => {});
                if (activeInvoices[chatId]?.trxId === trxId) delete activeInvoices[chatId];
                if (activeMonitors[trxId]) {
                    clearInterval(activeMonitors[trxId]);
                    delete activeMonitors[trxId];
                }
                return { stopMonitor: true };
            }

            if (status === 'expire' || status === 'cancel' || status === 'deny' || status === 'failure') {
                if (!isAutoMode) {
                    bot.sendMessage(
                        chatId,
                        `❌ <b>Tagihan ${escapeHtml(status)}.</b>\nSilakan buat tagihan Top Up yang baru.`,
                        { parse_mode: 'HTML' }
                    ).catch(() => {});
                }
                const invoiceMsgId = (activeInvoices[chatId]?.trxId === trxId)
                    ? activeInvoices[chatId].messageId
                    : fallbackMsgId;

                if (invoiceMsgId) bot.deleteMessage(chatId, invoiceMsgId).catch(() => {});
                if (activeInvoices[chatId]?.trxId === trxId) delete activeInvoices[chatId];
                if (activeMonitors[trxId]) {
                    clearInterval(activeMonitors[trxId]);
                    delete activeMonitors[trxId];
                }
                return { stopMonitor: true };
            }

            if (!isAutoMode) {
                bot.sendMessage(
                    chatId,
                    `⏳ <b>Belum Lunas.</b>\nID: <code>${escapeHtml(trxId)}</code> masih <b>Pending</b>.`,
                    { parse_mode: 'HTML' }
                ).catch(() => {});
            }
            return { stopMonitor: false };
        } else if (!isAutoMode && res && (res.status_message || res.message)) {
            bot.sendMessage(
                chatId,
                `❌ <b>Gagal mengecek status:</b>\n${escapeHtml(res.status_message || res.message)}`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }
    } catch (error) {
        if (!isAutoMode) {
            bot.sendMessage(chatId, `❌ Terjadi kesalahan jaringan: ${escapeHtml(error?.message || error)}`, {
                parse_mode: 'HTML'
            }).catch(() => {});
        }
    } finally {
        processingTrx.delete(trxId);
    }
    return { stopMonitor: false };
}

// ==========================================
// FUNGSI PEMANTAUAN REAL-TIME (LOOP)
// ==========================================
function mulaiPantauPembayaran(bot, chatId, trxId, expiresAt) {
    if (activeMonitors[trxId]) return;

    activeMonitors[trxId] = setInterval(async () => {
        if (Date.now() >= expiresAt) {
            clearInterval(activeMonitors[trxId]);
            delete activeMonitors[trxId];

            if (activeInvoices[chatId]?.trxId === trxId) {
                const msgId = activeInvoices[chatId].messageId;
                delete activeInvoices[chatId];
                bot.deleteMessage(chatId, msgId).catch(() => {});
                bot.sendMessage(
                    chatId,
                    `⌛ <b>Tagihan Hangus</b>\nID: <code>${escapeHtml(trxId)}</code> telah melewati batas waktu 5 menit. Silakan buat tagihan baru jika ingin melanjutkan Top Up.`,
                    { parse_mode: 'HTML' }
                ).catch(() => {});
            }
            return;
        }

        const hasil = await cekStatusPembayaran(bot, chatId, trxId, true);

        if (hasil && hasil.stopMonitor) {
            clearInterval(activeMonitors[trxId]);
            delete activeMonitors[trxId];
        }
    }, 5000);
}