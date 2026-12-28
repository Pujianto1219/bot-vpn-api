const fs = require('fs');
const path = require('path');

const dbPath = path.join(__dirname, 'servers.json');

let cachedServers = null;
let lastServersMtimeMs = 0;

function ensureDir() {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function normalizeServer(srv) {
    if (!srv || typeof srv !== 'object') return null;
    const portNum = Number(srv.port);
    const limitNum = Number(srv.limit);
    const quotaNum = Number(srv.quota);
    const hargaNum = Number(srv.harga_per_hari);
    const stokNum = Number(srv.stok_max);

    return {
        ...srv,
        id: String(srv.id || '').trim(),
        nama: String(srv.nama || srv.id || 'Server').trim(),
        host: String(srv.host || srv.ip || '').trim(),
        port: Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 22,
        username: String(srv.username || srv.user || 'root').trim(),
        password: srv.password !== undefined ? String(srv.password) : '',
        limit: Number.isFinite(limitNum) && limitNum >= 0 ? Math.floor(limitNum) : 1,
        quota: Number.isFinite(quotaNum) && quotaNum >= 0 ? Math.floor(quotaNum) : 0,
        harga_per_hari: Number.isFinite(hargaNum) && hargaNum >= 0 ? Math.round(hargaNum) : 0,
        stok_max: Number.isFinite(stokNum) && stokNum >= 1 ? Math.floor(stokNum) : 20
    };
}

function cloneList(list) {
    return list.map((item) => ({ ...item }));
}

function writeServers(data) {
    if (!Array.isArray(data)) {
        throw new Error('Data servers harus berupa Array.');
    }
    ensureDir();

    const cleaned = data.map(normalizeServer).filter(Boolean);
    const tmpPath = `${dbPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(cleaned, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, dbPath);

    try {
        fs.chmodSync(dbPath, 0o600);
        lastServersMtimeMs = fs.statSync(dbPath).mtimeMs;
    } catch {
        lastServersMtimeMs = Date.now();
    }
    cachedServers = cloneList(cleaned);
}

function readServers() {
    ensureDir();
    if (!fs.existsSync(dbPath)) {
        writeServers([]);
        return [];
    }

    try {
        const stat = fs.statSync(dbPath);
        if (cachedServers && stat.mtimeMs === lastServersMtimeMs) {
            return cloneList(cachedServers);
        }

        const parsed = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
        if (Array.isArray(parsed)) {
            const normalized = parsed.map(normalizeServer).filter(Boolean);
            cachedServers = normalized;
            lastServersMtimeMs = stat.mtimeMs;
            return cloneList(normalized);
        }
    } catch (err) {
        console.error('[ERR READ SERVERS]:', err.message);
    }

    return cachedServers ? cloneList(cachedServers) : [];
}

module.exports = { readServers, writeServers };