const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// Backup & Restore satu zip — AcilOffcial Tunneling
// Isi zip: users.json, servers.json, config.json, topup_status.json,
// qris_manual.png, .env (token bot ikut, zip ini RAHASIA).
// Auto backup tiap 12 jam ke admin, manual lewat /backup atau menu admin.
// Restore: admin ketik /restore lalu kirim file zip backup-nya ke bot.

const ADMIN_IDS = String(process.env.ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
const ADMIN_ID = ADMIN_IDS[0] || 0;
const ROOT = __dirname;
const ASSET_DIR = path.join(ROOT, 'asset');
const BACKUP_INTERVAL_MS = 12 * 60 * 60 * 1000;

const FILES = [
    { name: 'users.json', full: path.join(ASSET_DIR, 'users.json') },
    { name: 'servers.json', full: path.join(ASSET_DIR, 'servers.json') },
    { name: 'config.json', full: path.join(ASSET_DIR, 'config.json') },
    { name: 'topup_status.json', full: path.join(ASSET_DIR, 'topup_status.json') },
    { name: 'qris_manual.png', full: path.join(ASSET_DIR, 'qris_manual.png') },
    { name: '.env', full: path.join(ROOT, '.env') },
];
const ALLOWED = new Map(FILES.map((f) => [f.name, f.full]));

let isBackingUp = false;
const restorePending = new Set();

function escapeHtml(str) {
    return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function isAdmin(uid) { return ADMIN_IDS.some((id) => String(id) === String(uid)); }

// --- ZIP writer/reader tanpa dependency ---
const CRC_TABLE = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c;
    }
    return t;
})();
function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}
function makeZip(entries) {
    const chunks = [], central = [];
    let offset = 0;
    for (const { name, data } of entries) {
        const nameBuf = Buffer.from(name);
        const comp = zlib.deflateRawSync(data);
        const crc = crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
        local.writeUInt16LE(8, 8);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        chunks.push(local, nameBuf, comp);
        const cen = Buffer.alloc(46);
        cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
        cen.writeUInt16LE(8, 10); cen.writeUInt32LE(crc, 16);
        cen.writeUInt32LE(comp.length, 20); cen.writeUInt32LE(data.length, 24);
        cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
        central.push(cen, nameBuf);
        offset += 30 + nameBuf.length + comp.length;
    }
    const cenBuf = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(cenBuf.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...chunks, cenBuf, end]);
}
function readZip(buf) {
    const out = [];
    let i = 0;
    while (i + 30 <= buf.length && buf.readUInt32LE(i) === 0x04034b50) {
        const method = buf.readUInt16LE(i + 8);
        const compSize = buf.readUInt32LE(i + 18);
        const nameLen = buf.readUInt16LE(i + 26);
        const extraLen = buf.readUInt16LE(i + 28);
        const name = buf.slice(i + 30, i + 30 + nameLen).toString();
        const start = i + 30 + nameLen + extraLen;
        const comp = buf.slice(start, start + compSize);
        const data = method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp);
        out.push({ name, data });
        i = start + compSize;
    }
    return out;
}

function buildBackupZip() {
    const entries = [];
    for (const f of FILES) {
        if (fs.existsSync(f.full)) entries.push({ name: f.name, data: fs.readFileSync(f.full) });
    }
    return { zip: makeZip(entries), count: entries.length };
}

function summary() {
    let totalUser = 0, totalSaldo = 0, totalAkun = 0, totalServer = 0;
    try {
        const db = JSON.parse(fs.readFileSync(path.join(ASSET_DIR, 'users.json'), 'utf8'));
        totalUser = Object.keys(db).length;
        for (const u of Object.values(db)) {
            if (!u || typeof u !== 'object') continue;
            totalSaldo += Number(u.saldo || 0) || 0;
            if (Array.isArray(u.akun)) totalAkun += u.akun.length;
        }
    } catch {}
    try {
        const srv = JSON.parse(fs.readFileSync(path.join(ASSET_DIR, 'servers.json'), 'utf8'));
        if (Array.isArray(srv)) totalServer = srv.length;
    } catch {}
    return { totalUser, totalSaldo, totalAkun, totalServer };
}

async function kirimBackup(bot, chatId, sumber = 'Otomatis') {
    if (isBackingUp) {
        bot.sendMessage(chatId, '⏳ <i>Backup sebelumnya masih berjalan, tunggu sebentar...</i>', { parse_mode: 'HTML' }).catch(() => {});
        return;
    }
    isBackingUp = true;
    try {
        const { zip, count } = buildBackupZip();
        const s = summary();
        const now = new Date();
        const stamp = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
        const jam = now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' }).replace(':', '');
        const caption =
            `💾 <b>Backup Data (${sumber})</b>\n<blockquote>` +
            `├ Total User   : <b>${s.totalUser}</b>\n` +
            `├ Total Akun   : <b>${s.totalAkun}</b>\n` +
            `├ Total Saldo  : <b>Rp ${new Intl.NumberFormat('id-ID').format(s.totalSaldo)}</b>\n` +
            `├ Total Server : <b>${s.totalServer}</b>\n` +
            `└ Isi zip      : <b>${count} file</b> (user, server, config, QRIS, .env)</blockquote>\n` +
            `⚠️ <i>Zip ini berisi token bot &amp; token API server. Simpan baik-baik, jangan dibagikan.</i>\n` +
            `Restore: ketik <code>/restore</code> lalu kirim file zip ini ke bot.`;
        await bot.sendDocument(chatId, zip, { caption, parse_mode: 'HTML' },
            { filename: `backup-bot-vpn-${stamp}-${jam}.zip`, contentType: 'application/zip' });
    } catch (err) {
        console.error('[BACKUP ERROR]:', err.message || err);
        bot.sendMessage(chatId, `❌ <b>Backup gagal:</b>\n<code>${escapeHtml(err.message || err)}</code>`, { parse_mode: 'HTML' }).catch(() => {});
    } finally {
        isBackingUp = false;
    }
}

async function doRestore(bot, chatId, fileId) {
    const link = await bot.getFileLink(fileId);
    const res = await fetch(link);
    if (!res.ok) throw new Error(`Gagal mengunduh file dari Telegram (HTTP ${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    const entries = readZip(buf).filter((e) => ALLOWED.has(path.basename(e.name)));
    if (!entries.length) throw new Error('Zip tidak berisi file backup yang dikenal (users.json, servers.json, dll).');
    for (const e of entries) {
        if (e.name.endsWith('.json')) JSON.parse(e.data.toString('utf8'));
    }
    await kirimBackup(bot, chatId, 'Sebelum Restore');
    const restored = [];
    for (const e of entries) {
        const dest = ALLOWED.get(path.basename(e.name));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, e.data);
        restored.push(path.basename(e.name));
    }
    return restored;
}

module.exports = (bot) => {
    setInterval(() => kirimBackup(bot, ADMIN_ID, 'Otomatis'), BACKUP_INTERVAL_MS);

    bot.onText(/^\/backup(?:@\w+)?$/i, async (msg) => {
        if (!isAdmin(msg.chat.id)) return;
        await kirimBackup(bot, msg.chat.id, 'Manual');
    });

    bot.onText(/^\/restore(?:@\w+)?$/i, (msg) => {
        if (!isAdmin(msg.chat.id)) return;
        restorePending.add(msg.chat.id);
        bot.sendMessage(msg.chat.id,
            `♻️ <b>RESTORE DATA</b>\nKirim <b>file zip backup</b> (hasil auto/manual backup) ke chat ini sekarang.\n` +
            `Data user, server, config, QRIS, dan .env akan ditimpa isi zip itu, lalu bot restart.\n` +
            `<i>Sebelum menimpa, bot mengirim backup kondisi sekarang sebagai pengaman. Ketik /cancel untuk batal.</i>`,
            { parse_mode: 'HTML' }).catch(() => {});
    });

    bot.on('document', async (msg) => {
        const chatId = msg.chat.id;
        if (!restorePending.has(chatId) || !isAdmin(chatId)) return;
        restorePending.delete(chatId);
        try {
            bot.sendMessage(chatId, '⏳ Merestore data dari zip...').catch(() => {});
            const restored = await doRestore(bot, chatId, msg.document.file_id);
            await bot.sendMessage(chatId,
                `✅ <b>Restore berhasil!</b>\nFile dipulihkan: <code>${restored.join(', ')}</code>\nBot restart sekarang agar data baru terbaca.`,
                { parse_mode: 'HTML' }).catch(() => {});
            setTimeout(() => process.exit(0), 1500);
        } catch (err) {
            bot.sendMessage(chatId, `❌ <b>Restore gagal:</b>\n<code>${escapeHtml(err.message || err)}</code>\nData lama tidak diubah.`, { parse_mode: 'HTML' }).catch(() => {});
        }
    });

    bot.on('callback_query', async (query) => {
        const action = String(query.data || '');
        if (!isAdmin(query.from.id)) return;
        if (action === 'admin_backup_now') {
            bot.answerCallbackQuery(query.id, { text: 'Membuat backup...' }).catch(() => {});
            await kirimBackup(bot, query.message.chat.id, 'Manual');
        } else if (action === 'admin_restore') {
            restorePending.add(query.message.chat.id);
            bot.answerCallbackQuery(query.id).catch(() => {});
            bot.sendMessage(query.message.chat.id,
                `♻️ <b>RESTORE DATA</b>\nKirim <b>file zip backup</b> ke chat ini sekarang. Data akan ditimpa isi zip itu lalu bot restart.\n<i>Ketik /cancel untuk batal.</i>`,
                { parse_mode: 'HTML' }).catch(() => {});
        }
    });
};
