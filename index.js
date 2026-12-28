const fs = require('fs');
const path = require('path');

// ==========================================
// 0. LOADER .ENV BAWAAN (ZERO-DEPENDENCY) & TIMEZONE WIB
// ==========================================
function loadEnvFile(envFilePath = path.join(__dirname, '.env')) {
    if (!fs.existsSync(envFilePath)) return;
    const lines = fs.readFileSync(envFilePath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) continue;
        const key = line.slice(0, eqIdx).trim();
        let val = line.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        if (key && process.env[key] === undefined) {
            process.env[key] = val;
        }
    }
}
loadEnvFile();
process.env.TZ = process.env.TZ || 'Asia/Jakarta';

const TelegramBot = require('node-telegram-bot-api');
const { Client } = require('ssh2');
const express = require('express');

// ==========================================
// 1. KONFIGURASI BOT & VPS
// ==========================================
const token = process.env.BOT_TOKEN;
if (!token) {
    console.error('❌ BOT_TOKEN belum diatur di file .env atau Environment Pterodactyl!');
    process.exit(1);
}

const USERS_DB_PATH = path.join(__dirname, 'asset', 'users.json');

const bot = new TelegramBot(token, {
    polling: {
        interval: 300,
        autoStart: true,
        params: {
            timeout: 10,
            allowed_updates: JSON.stringify(['message', 'callback_query', 'chat_member'])
        }
    }
});

// ==========================================
// GLOBAL MIDDLEWARE: BLOKIR USER YANG DI-BAN (DENGAN CACHE MTIME)
// ==========================================
let bannedCache = new Set();
let lastUsersMtimeMs = 0;

function isUserBanned(uid) {
    try {
        const stat = fs.statSync(USERS_DB_PATH);
        if (stat.mtimeMs !== lastUsersMtimeMs) {
            const db = JSON.parse(fs.readFileSync(USERS_DB_PATH, 'utf8'));
            const nextBanned = new Set();
            for (const [id, data] of Object.entries(db)) {
                if (data && data.is_banned) nextBanned.add(String(id));
            }
            bannedCache = nextBanned;
            lastUsersMtimeMs = stat.mtimeMs;
        }
        return bannedCache.has(String(uid));
    } catch {
        return false;
    }
}

const originalProcessUpdate = bot.processUpdate.bind(bot);

bot.processUpdate = (update) => {
    const userId =
        update.message?.from?.id ||
        update.message?.chat?.id ||
        update.callback_query?.from?.id ||
        update.callback_query?.message?.chat?.id;

    if (userId && isUserBanned(userId)) {
        if (update.callback_query) {
            bot.answerCallbackQuery(update.callback_query.id, {
                text: '🚫 Akun Anda telah diblokir oleh Admin!',
                show_alert: true
            }).catch(() => {});
        } else if (update.message?.chat?.id) {
            bot.sendMessage(
                update.message.chat.id,
                `🚫 <b>𝐀𝐊𝐒𝐄𝐒 𝐃𝐈𝐓𝐎𝐋𝐀𝐊</b>\n\n<i>Akun Anda telah diblokir oleh Admin dan tidak dapat menggunakan layanan bot ini.</i>`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
        }
        return;
    }

    return originalProcessUpdate(update);
};

const DEFAULT_READY_TIMEOUT = Number(process.env.SSH_READY_TIMEOUT || 10000);
const DEFAULT_EXEC_TIMEOUT = Number(process.env.SSH_EXEC_TIMEOUT || 45000);

// Parser pintar: tetap menangkap JSON meski ada teks/warning sebelum tanda '{'
function parseBashOutput(stdoutStr, stderrStr, exitCode) {
    const raw = String(stdoutStr || '').trim();
    const stderr = String(stderrStr || '').trim();

    if (raw) {
        try {
            return JSON.parse(raw);
        } catch {
            const firstBrace = raw.indexOf('{');
            const lastBrace = raw.lastIndexOf('}');
            if (firstBrace !== -1 && lastBrace > firstBrace) {
                try {
                    return JSON.parse(raw.slice(firstBrace, lastBrace + 1));
                } catch {
                    // Lanjut ke fallback raw
                }
            }
        }
    }

    return {
        status: false,
        raw: raw || stderr,
        stderr,
        exitCode
    };
}

// ==========================================
// FUNGSI REMOTE SSH (MULTI-SERVER, ANTI-HANG)
// ==========================================
function runRemoteBash(command, serverConfig, execTimeoutMs = DEFAULT_EXEC_TIMEOUT) {
    return new Promise((resolve, reject) => {
        if (!serverConfig || !(serverConfig.host || serverConfig.ip)) {
            return reject(new Error('Data kredensial server tidak ditemukan di server.js.'));
        }

        const host = serverConfig.host || serverConfig.ip;
        const connectOpts = {
            host,
            port: Number(serverConfig.port || 22),
            username: serverConfig.username || serverConfig.user || 'root',
            readyTimeout: Number(serverConfig.readyTimeout || process.env.SSH_READY_TIMEOUT || 10000),
            keepaliveInterval: 10000,
            keepaliveCountMax: 3
        };

        if (serverConfig.privateKey) {
            connectOpts.privateKey = serverConfig.privateKey;
            if (serverConfig.passphrase) connectOpts.passphrase = serverConfig.passphrase;
        } else if (serverConfig.password || serverConfig.pass) {
            connectOpts.password = serverConfig.password || serverConfig.pass;
        } else {
            return reject(new Error(`Password/Key SSH untuk server ${host} belum diatur di server.js.`));
        }

        const conn = new Client();
        let settled = false;
        let stdoutData = '';
        let stderrData = '';

        const finish = (isSuccess, payload) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { conn.end(); } catch {}
            if (isSuccess) resolve(payload);
            else reject(payload);
        };

        const timer = setTimeout(() => {
            try { conn.destroy(); } catch {}
            finish(false, new Error(`Timeout eksekusi SSH (${Math.round(execTimeoutMs / 1000)}s) pada server ${host}`));
        }, execTimeoutMs);

        conn.on('ready', () => {
            conn.exec(command, (err, stream) => {
                if (err) {
                    return finish(false, new Error(`Gagal menjalankan perintah SSH: ${err.message}`));
                }

                stream.on('data', (chunk) => {
                    stdoutData += chunk.toString('utf8');
                });

                stream.stderr.on('data', (chunk) => {
                    stderrData += chunk.toString('utf8');
                });

                stream.on('close', (code) => {
                    const parsed = parseBashOutput(stdoutData, stderrData, code);
                    finish(true, parsed);
                });
            });
        });

        conn.on('error', (err) => {
            finish(false, new Error(`Koneksi SSH Gagal (${host}): ${err.message}`));
        });

        conn.on('close', () => {
            if (!settled) {
                finish(false, new Error(`Koneksi SSH terputus sebelum perintah selesai (${host}).`));
            }
        });

        try {
            conn.connect(connectOpts);
        } catch (err) {
            finish(false, new Error(`Konfigurasi SSH tidak valid (${host}): ${err.message}`));
        }
    });
}

// ==========================================
// 2. GLOBAL COMMAND /CANCEL
// ==========================================
bot.onText(/^\/cancel(?:@\w+)?$/i, (msg) => {
    const chatId = msg.chat.id;
    const status = { cancelled: false };

    bot.emit('cancel_input', chatId, status);

    if (status.cancelled) {
        bot.sendMessage(
            chatId,
            `❌ <b>𝐏𝐑𝐎𝐒𝐄𝐒 𝐃𝐈𝐁𝐀𝐓𝐀𝐋𝐊𝐀𝐍</b>\n\n<i>Semua input yang sedang berjalan telah dibatalkan.</i>`,
            {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [[{ text: '↩️ Kembali ke Menu Utama', callback_data: 'cek_join_channel' }]]
                }
            }
        ).catch(() => {});
    } else {
        bot.sendMessage(chatId, `ℹ️ <i>Tidak ada proses input yang sedang berjalan.</i>`, {
            parse_mode: 'HTML'
        }).catch(() => {});
    }
});

// ==========================================
// 3. INISIALISASI MODULE (ROUTING)
// ==========================================
require('./asset/admin.js')(bot, runRemoteBash);
require('./asset/menu.js')(bot, runRemoteBash);
require('./asset/create.js')(bot, runRemoteBash);
require('./asset/trial.js')(bot, runRemoteBash);
require('./asset/renew.js')(bot, runRemoteBash);
require('./asset/topup.js')(bot);
require('./backup.js')(bot);

// ==========================================
// 4. ERROR HANDLER & GRACEFUL SHUTDOWN (PTERODACTYL)
// ==========================================
let lastPollingErrLog = 0;
bot.on('polling_error', (err) => {
    const now = Date.now();
    if (now - lastPollingErrLog > 15000) {
        lastPollingErrLog = now;
        console.error(`[POLLING ERROR]: ${err.code || ''} ${err.message || err}`);
    }
});

process.on('unhandledRejection', (reason) => {
    console.error('[UNHANDLED REJECTION]:', reason?.message || reason);
});

process.on('uncaughtException', (err) => {
    console.error('[UNCAUGHT EXCEPTION]:', err?.stack || err);
});

// ==========================================
// 5. DUMMY SERVER (AGAR PTERODACTYL ONLINE)
// ==========================================
const app = express();
const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 3000);

app.get('/', (req, res) => {
    res.send('Bot Telegram AcilTunneling Berjalan Normal!');
});

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        uptime: Math.floor(process.uptime()),
        timezone: process.env.TZ
    });
});

const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`✅ Dummy Server berjalan di Port ${PORT}`);
    console.log(`🤖 Bot Telegram AcilTunneling berhasil terhubung (TZ: ${process.env.TZ})`);
});

async function gracefulShutdown(signal) {
    console.log(`⚠️ Menerima sinyal ${signal}, menghentikan bot secara aman...`);
    try {
        await bot.stopPolling();
    } catch {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
