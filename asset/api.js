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

module.exports = { buildApiCommand, createAccountCommand, trialAccountCommand, renewAccountCommand, deleteAccountCommand };
