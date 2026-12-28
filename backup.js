const fs = require('fs');
const path = require('path');

const ADMIN_ID = Number(String(process.env.ADMIN_IDS || '').split(',')[0]) || 0;
const ASSET_DIR = path.join(__dirname, 'asset');
const USERS_PATH = path.join(ASSET_DIR, 'users.json');
const SERVERS_PATH = path.join(ASSET_DIR, 'servers.json');
const CONFIG_PATH = path.join(ASSET_DIR, 'config.json');
const BACKUP_INTERVAL_MS = 12 * 60 * 60 * 1000; // Setiap 12 jam

let isBackingUp = false;

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function getTimeStampWIB() {
    const now = new Date();
    const waktuWIB = now.toLocaleString('id-ID', {
        timeZone: 'Asia/Jakarta',
        dateStyle: 'short',
        timeStyle: 'short'
    }) + ' WIB';
    const stamp = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }); // YYYY-MM-DD
    return { waktuWIB, stamp };
}

async function kirimBackup(bot, sumber = 'Otomatis') {
    if (isBackingUp) {
        if (sumber === 'Manual') {
            bot.sendMessage(ADMIN_ID, '⏳ <i>Proses backup sebelumnya masih berjalan, harap tunggu...</i>', {
                parse_mode: 'HTML'
            }).catch(() => {});
        }
        return;
    }

    isBackingUp = true;

    try {
        if (!fs.existsSync(USERS_PATH)) {
            await bot.sendMessage(
                ADMIN_ID,
                `⚠️ <b>Backup Gagal:</b> File <code>${escapeHtml(USERS_PATH)}</code> tidak ditemukan.`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
            return;
        }

        const rawUsers = fs.readFileSync(USERS_PATH, 'utf8');
        if (!rawUsers.trim()) {
            throw new Error('File users.json kosong.');
        }

        const db = JSON.parse(rawUsers);
        if (!db || typeof db !== 'object' || Array.isArray(db)) {
            throw new Error('Struktur users.json tidak valid.');
        }

        // Hitung ringkasan database
        const totalUser = Object.keys(db).length;
        let totalSaldo = 0;
        let totalAkun = 0;

        Object.values(db).forEach((u) => {
            if (!u || typeof u !== 'object') return;
            const sld = Number(u.saldo || 0);
            if (Number.isFinite(sld)) totalSaldo += sld;
            if (Array.isArray(u.akun)) totalAkun += u.akun.length;
        });

        let totalServer = 0;
        let rawServers = '';
        if (fs.existsSync(SERVERS_PATH)) {
            rawServers = fs.readFileSync(SERVERS_PATH, 'utf8');
            try {
                const parsedSrv = JSON.parse(rawServers);
                if (Array.isArray(parsedSrv)) totalServer = parsedSrv.length;
            } catch {}
        }

        let rawConfig = '';
        if (fs.existsSync(CONFIG_PATH)) {
            rawConfig = fs.readFileSync(CONFIG_PATH, 'utf8');
        }

        const { waktuWIB, stamp } = getTimeStampWIB();
        const formatSaldo = new Intl.NumberFormat('id-ID').format(totalSaldo);

        const caption =
            `<b>Backup Database (${escapeHtml(sumber)})</b>\n` +
            `<blockquote>` +
            `├ Total User   : <b>${totalUser}</b>\n` +
            `├ Total Akun   : <b>${totalAkun}</b>\n` +
            `├ Total Saldo  : <b>Rp ${formatSaldo}</b>\n` +
            `├ Total Server : <b>${totalServer}</b>\n` +
            `└ Waktu        : ${waktuWIB}` +
            `</blockquote>`;

        // 1. Kirim users.json
        await bot.sendDocument(
            ADMIN_ID,
            Buffer.from(rawUsers, 'utf8'),
            { caption, parse_mode: 'HTML' },
            { filename: `users-backup-${stamp}.json`, contentType: 'application/json' }
        );

        // 2. Kirim servers.json (jika ada & tidak kosong)
        if (rawServers.trim()) {
            await bot.sendDocument(
                ADMIN_ID,
                Buffer.from(rawServers, 'utf8'),
                { caption: `⚙️ <b>Backup Servers</b> (${waktuWIB})`, parse_mode: 'HTML' },
                { filename: `servers-backup-${stamp}.json`, contentType: 'application/json' }
            ).catch(() => {});
        }

        // 3. Kirim config.json (jika ada & tidak kosong)
        if (rawConfig.trim()) {
            await bot.sendDocument(
                ADMIN_ID,
                Buffer.from(rawConfig, 'utf8'),
                { caption: `🏷️ <b>Backup Config Diskon</b> (${waktuWIB})`, parse_mode: 'HTML' },
                { filename: `config-backup-${stamp}.json`, contentType: 'application/json' }
            ).catch(() => {});
        }
    } catch (err) {
        console.error('[BACKUP ERROR]:', err.message || err);
        bot.sendMessage(
            ADMIN_ID,
            `❌ <b>Backup Gagal:</b>\n<code>${escapeHtml(err?.message || err)}</code>`,
            { parse_mode: 'HTML' }
        ).catch(() => {});
    } finally {
        isBackingUp = false;
    }
}

module.exports = (bot) => {
    // 1. Jadwal Backup Otomatis tiap 12 jam
    setInterval(() => {
        kirimBackup(bot, 'Otomatis');
    }, BACKUP_INTERVAL_MS);

    // 2. Perintah Manual /backup (Khusus Admin)
    bot.onText(/^\/backup(?:@\w+)?$/i, async (msg) => {
        if (String(msg.chat.id) !== String(ADMIN_ID)) return;
        await kirimBackup(bot, 'Manual');
    });
};