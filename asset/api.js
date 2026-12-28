// Helper pemanggilan acil-api (API autoscript AcilOffcial Tunneling).
// Bot pusat tetap masuk lewat SSH, lalu di VPS pelanggan memanggil
// acil-api yang hanya mendengar di 127.0.0.1:8899. Token dibaca dari
// /etc/acil-api/token di VPS itu sendiri, jadi token tidak perlu
// disimpan di bot dan API tidak terekspos ke internet.
function buildApiCommand(method, apiPath, body) {
    const payload = body ? JSON.stringify(body) : '';
    const b64 = Buffer.from(payload, 'utf8').toString('base64');
    return [
        'TOKEN=$(cat /etc/acil-api/token 2>/dev/null)',
        'if [ -z "$TOKEN" ]; then echo \'{"status":false,"message":"acil-api belum aktif di VPS ini. Jalankan: acil-api install-service"}\'; exit 0; fi',
        `BODY=$(echo '${b64}' | base64 -d)`,
        `curl -s --max-time 170 -X ${method} "http://127.0.0.1:8899${apiPath}" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' ${body ? '-d "$BODY"' : ''}`,
    ].join('; ');
}

const createAccountCommand = (type, { username, password, days, iplimit, quota_gb }) =>
    buildApiCommand('POST', `/api/v1/accounts/${type}`, {
        username,
        ...(type === 'ssh' ? { password } : {}),
        days: Number(days),
        iplimit: Number(iplimit || 0),
        quota_gb: Number(quota_gb || 0),
    });

const trialAccountCommand = (type, { minutes, quota_gb }) =>
    buildApiCommand('POST', `/api/v1/trial/${type}`, {
        minutes: Number(minutes),
        ...(quota_gb !== undefined && quota_gb !== null ? { quota_gb: Number(quota_gb) } : {}),
    });

const renewAccountCommand = (type, { username, days, iplimit, quota_gb }) =>
    buildApiCommand('POST', `/api/v1/accounts/${type}/${encodeURIComponent(username)}/renew`, {
        days: Number(days),
        iplimit: Number(iplimit || 0),
        quota_gb: Number(quota_gb || 0),
    });

const deleteAccountCommand = (type, username) =>
    buildApiCommand('DELETE', `/api/v1/accounts/${type}/${encodeURIComponent(username)}`);


// ===== Mode langsung tanpa SSH =====
// Jika server di servers.json punya api_url + api_token, bot memanggil
// acil-api langsung lewat HTTPS dan tidak butuh password SSH sama sekali.
// Contoh: "api_url": "https://sg1.contoh.com/acil-api", "api_token": "..."
function hasApi(server) {
    return Boolean(server && server.api_url && server.api_token);
}

async function callApi(server, method, apiPath, body) {
    const base = String(server.api_url).replace(/\/+$/, '');
    const res = await fetch(base + apiPath, {
        method,
        headers: {
            Authorization: `Bearer ${server.api_token}`,
            'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(170000),
    });
    const data = await res.json().catch(() => null);
    if (!data) throw new Error(`API ${base} menjawab HTTP ${res.status} bukan JSON.`);
    return data;
}

// Jalankan aksi akun: langsung via API bila api_url terisi, selain itu
// lewat SSH memakai perintah curl localhost yang dibangun di atas.
async function runAccountAction(runRemoteBash, server, method, apiPath, body, sshCommand) {
    if (hasApi(server)) return callApi(server, method, apiPath, body);
    return runRemoteBash(sshCommand, server);
}
module.exports = { buildApiCommand, createAccountCommand, trialAccountCommand, renewAccountCommand, deleteAccountCommand, hasApi, callApi, runAccountAction };
