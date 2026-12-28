const fs = require('fs');
const path = require('path');

const configPath = path.join(__dirname, 'config.json');
const DEFAULT_CONFIG = { reseller_discount: 20 };

let cachedConfig = null;
let lastConfigMtimeMs = 0;

function ensureDir() {
    const dir = path.dirname(configPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function writeConfigAtomic(cfg) {
    ensureDir();
    const tmpPath = `${configPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2), 'utf8');
    fs.renameSync(tmpPath, configPath);

    try {
        lastConfigMtimeMs = fs.statSync(configPath).mtimeMs;
    } catch {
        lastConfigMtimeMs = Date.now();
    }
    cachedConfig = { ...cfg };
}

function readConfig() {
    ensureDir();
    if (!fs.existsSync(configPath)) {
        writeConfigAtomic({ ...DEFAULT_CONFIG });
        return { ...cachedConfig };
    }

    try {
        const stat = fs.statSync(configPath);
        if (cachedConfig && stat.mtimeMs === lastConfigMtimeMs) {
            return { ...cachedConfig };
        }
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            cachedConfig = { ...DEFAULT_CONFIG, ...parsed };
            lastConfigMtimeMs = stat.mtimeMs;
            return { ...cachedConfig };
        }
    } catch (err) {
        console.error('[ERR READ CONFIG]:', err.message);
    }

    return { ...DEFAULT_CONFIG };
}

function clampPersen(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    return Math.min(90, Math.max(0, Math.round(n)));
}

function getDiskonPersen() {
    return clampPersen(readConfig().reseller_discount);
}

function setDiskonPersen(persen) {
    const safePersen = clampPersen(persen);
    const cfg = readConfig();
    cfg.reseller_discount = safePersen;
    writeConfigAtomic(cfg);
    return safePersen;
}

// Cek apakah user masih reseller aktif (belum expired)
function isResellerAktif(userDb) {
    if (!userDb || !userDb.is_reseller) return false;
    const rawExp = userDb.reseller_expired || userDb.reseller_exp || userDb.reseller_until;
    if (!rawExp) return true;

    const expDate = new Date(rawExp);
    if (isNaN(expDate.getTime())) return false;
    return Date.now() < expDate.getTime();
}

// Hitung harga akhir per hari
function hitungHarga(userDb, hargaAsli) {
    const baseHarga = Number(hargaAsli);
    if (!Number.isFinite(baseHarga) || baseHarga <= 0) {
        return { harga: 0, isReseller: isResellerAktif(userDb), persen: 0 };
    }

    if (isResellerAktif(userDb)) {
        const persen = getDiskonPersen();
        const hargaDiskon = Math.max(1, Math.round(baseHarga - (baseHarga * persen / 100)));
        return { harga: hargaDiskon, isReseller: true, persen };
    }

    return { harga: Math.round(baseHarga), isReseller: false, persen: 0 };
}

module.exports = {
    getDiskonPersen,
    setDiskonPersen,
    isResellerAktif,
    hitungHarga
};