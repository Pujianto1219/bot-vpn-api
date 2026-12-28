const fs = require('fs');
const { readServers } = require('./server.js');
const { formatDetailAkun } = require('./detailakun.js');
const { hitungHarga } = require('./diskon.js');
const { createAccountCommand, hasApi, callApi, runAccountAction } = require('./api.js');

const dbPath = './asset/users.json';
const CHANNEL_USERNAME = process.env.CHANNEL_ID || '@AcilTestimoni';
const VALID_TYPES = ['ssh', 'vmess', 'vless', 'trojan'];
const MONITOR_INTERVAL_MS = 5 * 60 * 1000;   // Cek akurat ke VPS tiap 5 menit
const IP_NOTIF_COOLDOWN_MS = 60 * 60 * 1000; // Cooldown notif limit IP (1 jam)

function readDB() {
    if (!fs.existsSync(dbPath)) return {};
    return JSON.parse(fs.readFileSync(dbPath, 'utf8'));
}

function writeDB(data) {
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

function formatBytes(bytes) {
    const b = Number(bytes || 0);
    if (!Number.isFinite(b) || b <= 0) return '0 B';
    if (b >= 1099511627776) return `${(b / 1099511627776).toFixed(2)} TB`;
    if (b >= 1073741824) return `${(b / 1073741824).toFixed(2)} GB`;
    if (b >= 1048576) return `${(b / 1048576).toFixed(2)} MB`;
    if (b >= 1024) return `${(b / 1024).toFixed(2)} KB`;
    return `${Math.floor(b)} B`;
}

function formatTimeWIB(epochSec) {
    const ts = Number(epochSec || 0);
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const d = new Date(ts * 1000);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('id-ID', {
        timeZone: 'Asia/Jakarta',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
    }).replace('.', ':') + ' WIB';
}

function getTodayWIB() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());
}

function parseRemoteJson(res) {
    if (!res) return null;
    if (typeof res === 'object' && res.status === true && res.accounts) return res;
    const raw = typeof res === 'string' ? res : (typeof res.raw === 'string' ? res.raw : '');
    const start = raw.indexOf('{');
    if (start === -1) return null;
    try {
        return JSON.parse(raw.slice(start).trim());
    } catch {
        return null;
    }
}

// Bangun 1 script bash batch untuk mengecek seluruh akun di 1 VPS sekaligus (ringan & akurat)
function buildServerCheckCommand(items) {
    const safeItems = items.filter((item) => /^(SSH|VMESS|VLESS|TROJAN):[a-zA-Z0-9._-]{1,32}$/.test(item));
    const script = `
TODAY=$(date +%Y-%m-%d)
NOW_TS=$(date +%s)
TODAY_TS=$(date -d "$TODAY 00:00:00" +%s 2>/dev/null || echo 0)
CFG="/etc/xray/config.json"
ACCESS_LOG="/var/log/xray/access.log"
AUTH_LOG="/var/log/auth.log"
[ ! -r "$AUTH_LOG" ] && [ -r /var/log/secure ] && AUTH_LOG="/var/log/secure"

XRAY_RECENT=""
[ -r "$ACCESS_LOG" ] && XRAY_RECENT=$(tail -n 2000 "$ACCESS_LOG" 2>/dev/null || true)
SS_SNAP=$(ss -tnp 2>/dev/null || true)
PS_SNAP=$(ps -eo pid,args 2>/dev/null || true)
DB_PIDS=$(pgrep -x dropbear 2>/dev/null || true)
CUTOFF=$(date -d "3 minutes ago" "+%Y/%m/%d %H:%M:%S" 2>/dev/null || echo "")

printf '{"status":true,"server_date":"%s","accounts":{' "$TODAY"
FIRST=1

for ITEM in ${safeItems.join(' ')}; do
  PROTO="\${ITEM%%:*}"
  U="\${ITEM#*:}"
  EXISTS="false"
  EXP=""
  EXPIRED="false"
  LOCKED="false"
  QLIM=0
  QUSED=0
  QEX="false"
  IPLIM=0
  IPACT=0
  IPEX="false"
  VIOL=0
  UNLOCK_TS=0
  LF=""
  UF=""

  if [ "$PROTO" = "SSH" ]; then
    LF="/var/lib/kyt/lockipssh.txt"
    UF="/var/lib/kyt/unlock_ssh.txt"
    [ ! -r "$UF" ] && [ -r /var/lib/kyt/unlockipssh.txt ] && UF="/var/lib/kyt/unlockipssh.txt"

    if id -- "$U" >/dev/null 2>&1; then
      EXISTS="true"
      ERAW=$(LC_ALL=C chage -l "$U" 2>/dev/null | awk -F': ' '/Account expires/ {print $2; exit}')
      if [ -n "$ERAW" ] && [ "$ERAW" != "never" ]; then
        EXP=$(LC_ALL=C date -d "$ERAW" +%Y-%m-%d 2>/dev/null || echo "")
      fi
      PST=$(LC_ALL=C passwd -S "$U" 2>/dev/null | awk '{print $2}')
      if [ "$PST" = "L" ] || [ "$PST" = "LK" ]; then
        LOCKED="true"
      fi
    fi

    [ -r "/etc/kyt/limit/ssh/quota/$U" ] && QLIM=$(tr -dc '0-9' < "/etc/kyt/limit/ssh/quota/$U")
    [ -r "/etc/limit/ssh/$U" ] && QUSED=$(tr -dc '0-9' < "/etc/limit/ssh/$U")
    [ -r "/etc/kyt/limit/ssh/ip/$U" ] && IPLIM=$(tr -dc '0-9' < "/etc/kyt/limit/ssh/ip/$U")
    [ -z "$QLIM" ] && QLIM=0
    [ -z "$QUSED" ] && QUSED=0
    [ -z "$IPLIM" ] && IPLIM=0

    if [ "$EXISTS" = "true" ]; then
      SSH_PIDS=$(printf '%s\\n' "$PS_SNAP" | awk -v u="$U" '$0 ~ ("sshd: " u "(@|[[:space:]]|$)") {print $1}')
      IPACT=$( (
        for P in $SSH_PIDS; do
          printf '%s\\n' "$SS_SNAP" | awk -v p="pid=$P," '$1 == "ESTAB" && index($0, p) > 0 {print $5}'
        done
        if [ -n "$DB_PIDS" ] && [ -r "$AUTH_LOG" ]; then
          tail -n 2000 "$AUTH_LOG" 2>/dev/null | grep -F "Password auth succeeded for '$U'" | while IFS= read -r L; do
            DP=$(printf '%s' "$L" | sed -nE 's/.*dropbear\\[([0-9]+)\\].*/\\1/p')
            if [ -n "$DP" ] && printf '%s\\n' "$DB_PIDS" | grep -Fxq "$DP"; then
              printf '%s\\n' "$L" | sed -nE 's/.*from ([0-9a-fA-F.:]+):[0-9]+.*/\\1/p'
            fi
          done
        fi
      ) | sed -E 's/^\\[//; s/\\]:[0-9]+$//; s/:[0-9]+$//; s/^::ffff://' | grep -Ev '^(127\\.0\\.0\\.1|::1|)$' | sort -u | wc -l )
    fi
  else
    case "$PROTO" in
      VMESS)  MK="###"; DIR="vmess";  DB="/etc/vmess/.vmess.db";   LF="/var/lib/kyt/lockipvmess.txt";  UF="/var/lib/kyt/unlock_vmess.txt" ;;
      VLESS)  MK="#&";  DIR="vless";  DB="/etc/vless/.vless.db";   LF="/var/lib/kyt/lockipvless.txt";  UF="/var/lib/kyt/unlock_vless.txt" ;;
      TROJAN) MK="#!";  DIR="trojan"; DB="/etc/trojan/.trojan.db"; LF="/var/lib/kyt/lockiptrojan.txt"; UF="/var/lib/kyt/unlock_trojan.txt" ;;
    esac

    if [ -r "$CFG" ]; then
      CINFO=$(awk -v mk="$MK" -v u="$U" '
        { sub(/\\r$/, "") }
        $1 == mk && $2 == u {
          e = $3; lk = 0;
          if (getline nl > 0) { if (nl ~ /LOCKED/) lk = 1 }
          print e "\\t" lk;
          exit;
        }
      ' "$CFG")
      if [ -n "$CINFO" ]; then
        EXISTS="true"
        EXP=$(printf '%s' "$CINFO" | cut -f1)
        [ "$(printf '%s' "$CINFO" | cut -f2)" = "1" ] && LOCKED="true"
      fi
    fi

    if [ "$EXISTS" = "false" ] && [ -r "$DB" ]; then
      DEXP=$(awk -v u="$U" '
        { sub(/\\r$/, "") }
        ($1 == "###" || $1 == "#&#" || $1 == "#&" || $1 == "#!") && $2 == u { e = $3 }
        END { if (e != "") print e }
      ' "$DB")
      if [ -n "$DEXP" ]; then
        EXISTS="true"
        EXP="$DEXP"
        LOCKED="true"
      fi
    fi

    [ -r "/etc/$DIR/$U" ] && QLIM=$(tr -dc '0-9' < "/etc/$DIR/$U")
    [ -r "/etc/limit/$DIR/$U" ] && QUSED=$(tr -dc '0-9' < "/etc/limit/$DIR/$U")
    [ -r "/etc/kyt/limit/$DIR/ip/$U" ] && IPLIM=$(tr -dc '0-9' < "/etc/kyt/limit/$DIR/ip/$U")
    [ -z "$QLIM" ] && QLIM=0
    [ -z "$QUSED" ] && QUSED=0
    [ -z "$IPLIM" ] && IPLIM=0

    if [ -n "$XRAY_RECENT" ]; then
      IPACT=$(printf '%s\\n' "$XRAY_RECENT" | awk -v u="$U" -v cut="$CUTOFF" '
        $0 ~ ("email: " u "([[:space:]]|$)") {
          ts = $1 " " $2
          if (cut == "" || ts >= cut) {
            ip = ($3 == "from") ? $4 : $3
            sub(/^(tcp|udp):/, "", ip)
            sub(/:[0-9]+$/, "", ip)
            gsub(/[\\[\\]]/, "", ip)
            sub(/^::ffff:/, "", ip)
            if (ip != "" && ip != "127.0.0.1" && ip != "::1") ips[ip] = 1
          }
        }
        END { c = 0; for (k in ips) c++; print c }
      ')
    fi
  fi

  if [ -n "$LF" ] && [ -r "$LF" ]; then
    VIOL=$(awk -v u="$U" '
      { sub(/\\r$/, "") }
      $0 == u { c++; next }
      {
        split($0, a, /[|[:space:]]+/)
        if (a[1] == u) {
          if (a[2] ~ /^[0-9]+$/ && a[2] > ex) ex = a[2]
          else c++
        }
      }
      END { print (ex > c ? ex : c) + 0 }
    ' "$LF" 2>/dev/null || echo 0)
  fi

  if [ -n "$UF" ] && [ -r "$UF" ]; then
    UNLOCK_TS=$(awk -v u="$U" '
      { sub(/\\r$/, ""); split($0, a, /[|[:space:]]+/) }
      a[1] == u && a[2] ~ /^[0-9]+$/ { ts = a[2] }
      END { print ts + 0 }
    ' "$UF" 2>/dev/null || echo 0)
  fi

  case "$VIOL" in ''|*[!0-9]*) VIOL=0 ;; esac
  case "$UNLOCK_TS" in ''|*[!0-9]*) UNLOCK_TS=0 ;; esac
  case "$IPACT" in ''|*[!0-9]*) IPACT=0 ;; esac

  if [ -n "$EXP" ]; then
    ETS=$(date -d "$EXP 00:00:00" +%s 2>/dev/null || echo 0)
    if [ "$ETS" -gt 0 ] && [ "$TODAY_TS" -gt 0 ] && [ "$ETS" -le "$TODAY_TS" ]; then
      EXPIRED="true"
    fi
  fi

  if [ "$QLIM" -gt 0 ] && [ "$QUSED" -ge "$QLIM" ]; then
    QEX="true"
  fi

  if [ "$IPLIM" -gt 0 ] && [ "$IPACT" -gt "$IPLIM" ]; then
    IPEX="true"
  fi
  if [ "$UNLOCK_TS" -gt "$NOW_TS" ]; then
    IPEX="true"
  fi
  if [ "$LOCKED" = "true" ] && [ "$EXPIRED" = "false" ] && [ "$QEX" = "false" ] && [ "$IPLIM" -gt 0 ]; then
    IPEX="true"
  fi

  [ "$FIRST" -eq 0 ] && printf ','
  FIRST=0
  printf '"%s":{"exists":%s,"exp":"%s","expired":%s,"locked":%s,"quota_limit":%s,"quota_used":%s,"quota_exceeded":%s,"ip_limit":%s,"ip_active":%s,"ip_exceeded":%s,"lock_viol":%s,"unlock_ts":%s}' \\
    "$ITEM" "$EXISTS" "$EXP" "$EXPIRED" "$LOCKED" "$QLIM" "$QUSED" "$QEX" "$IPLIM" "$IPACT" "$IPEX" "$VIOL" "$UNLOCK_TS"
done
printf '}}\\n'
`;

    const b64 = Buffer.from(script, 'utf8').toString('base64');
    return `echo '${b64}' | base64 -d | bash`;
}

// Bangun perintah cek duplikat presisi (sinkron dengan addssh / addvmess / addvless / addtrojan)
function buildDuplicateCheckCommand(type, username) {
    let script = '';
    if (type === 'ssh') {
        script = `id -- "${username}" >/dev/null 2>&1 && echo ADA || echo KOSONG`;
    } else {
        const dbMap = {
            vmess: '/etc/vmess/.vmess.db',
            vless: '/etc/vless/.vless.db',
            trojan: '/etc/trojan/.trojan.db'
        };
        const dbFile = dbMap[type];
        script = `
U=$(printf '%s' "${username}" | tr '[:upper:]' '[:lower:]')
FOUND=0
if [ -r /etc/xray/config.json ]; then
  awk -v u="$U" '
    { sub(/\\r$/, "") }
    ($1 == "###" || $1 == "#&" || $1 == "#!" || $1 == "##@") && tolower($2) == u { f = 1; exit }
    match($0, /"email"[[:space:]]*:[[:space:]]*"[^"]+"/) {
      em = substr($0, RSTART, RLENGTH)
      sub(/.*"email"[[:space:]]*:[[:space:]]*"/, "", em)
      sub(/"$/, "", em)
      if (tolower(em) == u) { f = 1; exit }
    }
    END { exit(f ? 0 : 1) }
  ' /etc/xray/config.json && FOUND=1
fi
if [ "$FOUND" -eq 0 ] && [ -r "${dbFile}" ]; then
  awk -v u="$U" '
    { sub(/\\r$/, "") }
    ($1 == "###" || $1 == "#&#" || $1 == "#&" || $1 == "#!") && tolower($2) == u { f = 1; exit }
    END { exit(f ? 0 : 1) }
  ' "${dbFile}" && FOUND=1
fi
[ "$FOUND" -eq 1 ] && echo ADA || echo KOSONG
`;
    }
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    return `echo '${b64}' | base64 -d | bash`;
}

const createSessions = {};
let isMonitoring = false;

module.exports = (bot, runRemoteBash) => {

    // ==========================================
    // 3. MONITORING AKURAT KE SERVER (EXPIRED, LIMIT QUOTA, LIMIT IP)
    // ==========================================
    async function runAccountMonitor() {
        if (isMonitoring) return;
        isMonitoring = true;

        try {
            const snapshotDb = readDB();
            const servers = readServers();
            const serverMap = new Map(servers.map((s) => [String(s.id), s]));

            // Kelompokkan seluruh akun aktif non-trial per server_id
            const byServer = new Map();
            const orphanAccounts = [];

            Object.entries(snapshotDb).forEach(([uid, userData]) => {
                if (!userData || !Array.isArray(userData.akun)) return;

                userData.akun.forEach((akun) => {
                    if (!akun || akun.is_trial || !akun.username || !akun.jenis) return;
                    const proto = String(akun.jenis).toUpperCase();
                    if (!['SSH', 'VMESS', 'VLESS', 'TROJAN'].includes(proto)) return;
                    if (!/^[a-zA-Z0-9._-]{1,32}$/.test(akun.username)) return;

                    // Lewati jika sudah expired & notif exp sudah terkirim
                    if (akun.notif_exp_sent && !serverMap.has(String(akun.server_id || ''))) return;

                    const sid = String(akun.server_id || '');
                    const entry = { uid, proto, username: akun.username, server_id: sid };

                    if (serverMap.has(sid)) {
                        if (!byServer.has(sid)) byServer.set(sid, []);
                        byServer.get(sid).push(entry);
                    } else {
                        orphanAccounts.push(entry);
                    }
                });
            });

            // Query 1 kali per VPS
            const serverResults = new Map();
            for (const [sid, entries] of byServer.entries()) {
                const serverData = serverMap.get(sid);
                const uniqueKeys = [...new Set(entries.map((e) => `${e.proto}:${e.username}`))];
                if (uniqueKeys.length === 0) continue;

                try {
                    const rawRes = hasApi(serverData)
                        ? await callApi(serverData, 'POST', '/api/v1/accounts/check', { items: uniqueKeys })
                        : await runRemoteBash(buildServerCheckCommand(uniqueKeys), serverData);
                    const parsed = parseRemoteJson(rawRes);
                    if (parsed && parsed.status === true && parsed.accounts) {
                        serverResults.set(sid, parsed);
                    }
                } catch (err) {
                    console.error(`[WARN MONITOR SERVER ${sid}]:`, err.message || err);
                }
            }

            // Re-read DB terbaru sebelum menyimpan perubahan (anti race condition dengan order baru)
            const freshDb = readDB();
            const todayWIB = getTodayWIB();
            const nowMs = Date.now();
            const notifQueue = [];
            let adaPerubahan = false;

            const actionKeyboard = {
                inline_keyboard: [
                    [
                        { text: 'Renew Akun', callback_data: 'menu_renew_main', style: 'success' },
                        { text: 'Buat Akun Baru', callback_data: 'menu_create_main', style: 'primary' }
                    ]
                ]
            };

            Object.entries(freshDb).forEach(([uid, userData]) => {
                if (!userData || !Array.isArray(userData.akun)) return;

                userData.akun.forEach((akun) => {
                    if (!akun || akun.is_trial || !akun.username || !akun.jenis) return;

                    const proto = String(akun.jenis).toUpperCase();
                    const sid = String(akun.server_id || '');
                    const srvName = akun.server_nama
                        ? akun.server_nama.split('(')[0].trim()
                        : (sid || '-');
                    const key = `${proto}:${akun.username}`;
                    const srvRes = serverResults.get(sid);

                    // Fallback lokal hanya jika server sudah dihapus dari servers.json
                    if (!srvRes) {
                        if (!serverMap.has(sid) && !akun.notif_exp_sent && akun.expired && /^\d{4}-\d{2}-\d{2}$/.test(akun.expired)) {
                            if (todayWIB >= akun.expired) {
                                akun.notif_exp_sent = true;
                                adaPerubahan = true;
                                notifQueue.push({
                                    uid,
                                    text:
                                        `<b>Masa Aktif Akun Berakhir</b>\n` +
                                        `<blockquote>` +
                                        `├ Username : <code>${escapeHtml(akun.username)}</code>\n` +
                                        `├ Layanan  : <b>${escapeHtml(proto)}</b>\n` +
                                        `├ Server   : <b>${escapeHtml(srvName)}</b>\n` +
                                        `└ Expired  : <b>${escapeHtml(akun.expired)}</b>` +
                                        `</blockquote>\n\n` +
                                        `Masa aktif akun VPN Anda telah habis. Silakan perpanjang atau buat akun baru melalui tombol di bawah ini.`,
                                    reply_markup: actionKeyboard
                                });
                            }
                        }
                        return;
                    }

                    const st = srvRes.accounts[key];
                    if (!st) return;

                    const serverDate = srvRes.server_date || todayWIB;

                    // 1. Sinkronkan tanggal expired aktual dari server (termasuk jika sudah di-renew)
                    if (st.exp && /^\d{4}-\d{2}-\d{2}$/.test(st.exp)) {
                        if (akun.expired !== st.exp) {
                            akun.expired = st.exp;
                            adaPerubahan = true;
                        }
                        // Jika masa aktif baru > tanggal server, reset flag expired
                        if (st.exp > serverDate && akun.notif_exp_sent) {
                            akun.notif_exp_sent = false;
                            adaPerubahan = true;
                        }
                    }

                    // 2. Cek Expired Akurat (berdasarkan tanggal VPS atau sudah terhapus cron xp saat tgl habis)
                    const localExp = /^\d{4}-\d{2}-\d{2}$/.test(String(akun.expired || '')) ? akun.expired : '';
                    const isExpired =
                        st.expired === true ||
                        (st.exists === false && localExp !== '' && serverDate >= localExp);

                    if (isExpired) {
                        if (!akun.notif_exp_sent) {
                            akun.notif_exp_sent = true;
                            adaPerubahan = true;
                            notifQueue.push({
                                uid,
                                text:
                                    `<b>Masa Aktif Akun Berakhir</b>\n` +
                                    `<blockquote>` +
                                    `├ Username : <code>${escapeHtml(akun.username)}</code>\n` +
                                    `├ Layanan  : <b>${escapeHtml(proto)}</b>\n` +
                                    `├ Server   : <b>${escapeHtml(srvName)}</b>\n` +
                                    `└ Expired  : <b>${escapeHtml(akun.expired || serverDate)}</b>` +
                                    `</blockquote>\n\n` +
                                    `Masa aktif akun VPN Anda telah habis sesuai waktu server. Silakan perpanjang atau buat akun baru melalui tombol di bawah ini.`,
                                reply_markup: actionKeyboard
                            });
                        }
                        return; // Jangan kirim notif kuota/IP untuk akun yang sudah expired
                    }

                    // 3. Cek Limit Quota Melebihi Batas
                    if (st.quota_exceeded === true) {
                        if (!akun.notif_quota_sent) {
                            akun.notif_quota_sent = true;
                            adaPerubahan = true;
                            const usedStr = formatBytes(st.quota_used);
                            const limStr = formatBytes(st.quota_limit);
                            const statusText = st.locked ? 'Terkunci / Nonaktif' : 'Melebihi Batas';

                            notifQueue.push({
                                uid,
                                text:
                                    `<b>Peringatan: Batas Kuota Terlampaui</b>\n` +
                                    `<blockquote>` +
                                    `├ Username  : <code>${escapeHtml(akun.username)}</code>\n` +
                                    `├ Layanan   : <b>${escapeHtml(proto)}</b>\n` +
                                    `├ Server    : <b>${escapeHtml(srvName)}</b>\n` +
                                    `├ Pemakaian : <b>${usedStr} / ${limStr}</b>\n` +
                                    `└ Status    : <b>${statusText}</b>` +
                                    `</blockquote>\n\n` +
                                    `Pemakaian kuota akun VPN Anda telah melebihi batas yang ditetapkan. Silakan perpanjang (renew) untuk mereset kuota atau buat akun baru.`,
                                reply_markup: actionKeyboard
                            });
                        }
                    } else if (st.quota_limit > 0 && st.quota_used < st.quota_limit && akun.notif_quota_sent) {
                        // Reset otomatis jika kuota sudah direset/diperpanjang
                        akun.notif_quota_sent = false;
                        adaPerubahan = true;
                    }

                                        // 4. Cek Limit IP Melebihi Batas (Durasi Lock Sesuai Pelanggaran, Tanpa Button)
                    if (st.ip_exceeded === true) {
                        const nowSec = Math.floor(nowMs / 1000);
                        const rawViol = Number(st.lock_viol || 0);
                        const unlockTs = Number(st.unlock_ts || 0);
                        const isLocked = st.locked === true;

                        let violStage = rawViol;
                        if (isLocked && unlockTs > nowSec) {
                            const remMin = Math.ceil((unlockTs - nowSec) / 60);
                            const inferredStage = remMin > 10 ? 3 : (remMin > 5 ? 2 : 1);
                            if (inferredStage > violStage) violStage = inferredStage;
                        } else if (isLocked && violStage <= 0) {
                            const alreadyLockedNotif = akun.notif_ip_sent && akun.notif_ip_locked === true;
                            const prevCount = Number(akun.ip_lock_count || 0);
                            violStage = alreadyLockedNotif ? Math.max(1, prevCount) : Math.min(4, prevCount + 1);
                        }

                        const isPermanent = isLocked && violStage >= 4;
                        const ipSig = `${isLocked ? 1 : 0}:${violStage}:${unlockTs}`;
                        const stageChanged = akun.notif_ip_sig !== ipSig;
                        const lastIpSent = akun.notif_ip_at ? new Date(akun.notif_ip_at).getTime() : 0;
                        const cooldownPassed = !lastIpSent || (nowMs - lastIpSent >= IP_NOTIF_COOLDOWN_MS);

                        const shouldSend = !akun.notif_ip_sent || stageChanged || (!isPermanent && cooldownPassed);

                        if (shouldSend) {
                            akun.notif_ip_sent = true;
                            akun.notif_ip_at = new Date().toISOString();
                            akun.notif_ip_sig = ipSig;
                            akun.notif_ip_locked = isLocked;
                            if (isLocked && violStage > 0) {
                                akun.ip_lock_count = Math.min(4, violStage);
                            }
                            adaPerubahan = true;

                            const maxIp = st.ip_limit || akun.limit_ip || akun.detail?.iplimit || '-';
                            const activeInfo = st.ip_active > 0
                                ? `${st.ip_active} IP Aktif`
                                : 'Terdeteksi Multi-Login';

                            let violLine = '';
                            let statusText = 'Melebihi Batas IP';
                            let unlockLine = '';
                            let footerMsg = 'Akun VPN Anda terdeteksi melebihi batas maksimal perangkat (Limit IP). Segera matikan koneksi di perangkat lain sebelum akun dikunci otomatis oleh sistem (5 menit → 10 menit → 20 menit → permanen).';

                            if (isLocked) {
                                if (isPermanent) {
                                    violLine = `├ Pelanggaran : <b>Ke-4 (Batas Maksimal)</b>\n`;
                                    statusText = 'Terkunci Permanen (Banned)';
                                    footerMsg = 'Akun VPN Anda telah dikunci secara permanen karena melanggar batas perangkat (Limit IP) sebanyak 4 kali. Silakan hubungi Admin untuk bantuan lebih lanjut.';
                                } else {
                                    const durMap = { 1: '5 Menit', 2: '10 Menit', 3: '20 Menit' };
                                    const durLabel = durMap[violStage] || (
                                        unlockTs > nowSec
                                            ? `${Math.max(1, Math.ceil((unlockTs - nowSec) / 60))} Menit`
                                            : '5 Menit'
                                    );

                                    violLine = `├ Pelanggaran : <b>Ke-${violStage}</b>\n`;
                                    statusText = `Terkunci ${durLabel}`;

                                    if (unlockTs > nowSec) {
                                        const remMin = Math.max(1, Math.ceil((unlockTs - nowSec) / 60));
                                        const jamBuka = formatTimeWIB(unlockTs);
                                        unlockLine = `└ Aktif Lagi  : <b>${jamBuka} (±${remMin} menit)</b>\n`;
                                    }

                                    let nextWarn = 'Mohon matikan koneksi di perangkat lain agar tidak naik ke tahap kunci berikutnya hingga permanen.';
                                    if (violStage === 1) {
                                        nextWarn = 'Mohon matikan koneksi di perangkat lain agar tidak naik ke tahap berikutnya (10 menit → 20 menit → permanen).';
                                    } else if (violStage === 2) {
                                        nextWarn = 'Mohon matikan koneksi di perangkat lain agar tidak naik ke tahap berikutnya (20 menit → permanen).';
                                    } else if (violStage === 3) {
                                        nextWarn = 'Pelanggaran berikutnya (ke-4) akan menyebabkan akun terkunci permanen.';
                                    }

                                    footerMsg = `Akun VPN Anda dikunci otomatis selama <b>${durLabel}</b> karena melebihi batas perangkat (Limit IP). ${nextWarn}`;
                                }
                            }

                            const statusPrefix = unlockLine ? '├' : '└';

                            notifQueue.push({
                                uid,
                                text:
                                    `<b>Peringatan: Limit IP Terlampaui</b>\n` +
                                    `<blockquote>` +
                                    `├ Username    : <code>${escapeHtml(akun.username)}</code>\n` +
                                    `├ Layanan     : <b>${escapeHtml(proto)}</b>\n` +
                                    `├ Server      : <b>${escapeHtml(srvName)}</b>\n` +
                                    `├ Batas IP    : <b>${escapeHtml(maxIp)} Device</b>\n` +
                                    `├ Terdeteksi  : <b>${escapeHtml(activeInfo)}</b>\n` +
                                    violLine +
                                    `${statusPrefix} Status      : <b>${statusText}</b>\n` +
                                    unlockLine +
                                    `</blockquote>\n\n` +
                                    footerMsg
                            });
                        }
                    } else if (akun.notif_ip_sent || akun.notif_ip_sig || akun.notif_ip_locked) {
                        akun.notif_ip_sent = false;
                        akun.notif_ip_sig = '';
                        akun.notif_ip_locked = false;
                        adaPerubahan = true;
                    }
                });
            });

            if (adaPerubahan) writeDB(freshDb);

            // Kirim notifikasi secara berurutan dengan jeda tipis (aman dari rate limit Telegram)
                        for (const item of notifQueue) {
                const sendOpts = { parse_mode: 'HTML' };
                if (item.reply_markup) sendOpts.reply_markup = item.reply_markup;
                await bot.sendMessage(item.uid, item.text, sendOpts).catch(() => {});
                await new Promise((r) => setTimeout(r, 80));
            }
        } catch (err) {
            console.error('[ERR MONITOR AKUN]:', err.message || err);
        } finally {
            isMonitoring = false;
        }
    }

    // Jalankan cek awal 45 detik setelah bot nyala, lalu tiap 5 menit
    setTimeout(runAccountMonitor, 45 * 1000);
    setInterval(runAccountMonitor, MONITOR_INTERVAL_MS);

    // Tangkap /cancel dari index.js
    bot.on('cancel_input', (chatId, status) => {
        if (createSessions[chatId]) {
            delete createSessions[chatId];
            status.cancelled = true;
        }
    });

    // ==========================================
    // 1. TANGKAP TOMBOL & KONFIRMASI
    // ==========================================
    bot.on('callback_query', async (query) => {
        const chatId = query.message.chat.id;
        const action = query.data;

        // A. AWAL PEMBUATAN AKUN (TOMBOL VPN DIKLIK)
        if (action.startsWith('create_')) {
            const db = readDB();
            if (!db[chatId]) {
                bot.answerCallbackQuery(query.id).catch(() => {});
                return bot.sendMessage(chatId, '❌ Anda belum terdaftar. Ketik /start.');
            }

            const parts = action.split('_');
            const type = parts[1]; // ssh, vmess, vless, trojan
            const serverId = parts.slice(2).join('_');

            if (!VALID_TYPES.includes(type)) {
                return bot.answerCallbackQuery(query.id, { text: 'Jenis layanan tidak valid!' });
            }

            const daftarServer = readServers();
            const serverData = daftarServer.find((s) => String(s.id) === String(serverId));
            if (!serverData) {
                return bot.answerCallbackQuery(query.id, { text: 'Server tidak ditemukan!' });
            }

            createSessions[chatId] = { step: 1, type, serverData, data: {} };

            const optsCreate = {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [[{ text: '❌ BATALKAN', callback_data: 'cancel_create' }]]
                }
            };
            const { harga, isReseller, persen } = hitungHarga(db[chatId], serverData.harga_per_hari);
            const rpHari = new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0 }).format(harga);
            const tagDiskon = isReseller ? ` <i>(👑 -${persen}%)</i>` : '';

            bot.sendMessage(
                chatId,
                `<b>[ ➕ CREATE ${type.toUpperCase()} ]</b>\nPaket: <b>${escapeHtml(serverData.nama)}</b>\nTarif: <code>Rp ${rpHari}</code>/Hari${tagDiskon}\n\nSilakan ketik <b>Username</b> untuk akun ini:\n<i>(Maksimal 12 karakter, hanya huruf & angka)</i>:`,
                optsCreate
            );
            bot.answerCallbackQuery(query.id).catch(() => {});
        }

        // B. BATALKAN PROSES CREATE AKUN
        else if (action === 'cancel_create') {
            if (createSessions[chatId]) {
                delete createSessions[chatId];
                bot.editMessageText(`❌ <b>Pembuatan akun dibatalkan.</b>`, {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: 'HTML'
                }).catch(() => {});
                return bot.answerCallbackQuery(query.id).catch(() => {});
            }
            return bot.answerCallbackQuery(query.id, { text: 'Sesi sudah tidak aktif.' }).catch(() => {});
        }

        // C. EKSEKUSI PEMBUATAN AKUN (TOMBOL 'LANJUT BUAT AKUN' DIKLIK)
        else if (action === 'exec_create') {
            if (!createSessions[chatId]) {
                return bot.answerCallbackQuery(query.id, { text: 'Sesi sudah tidak aktif.', show_alert: true }).catch(() => {});
            }

            const session = createSessions[chatId];
            const { type, serverData, data } = session;
            const { hari, totalHarga, user, pass } = data;

            if (!user || !hari || !Number.isFinite(totalHarga) || (type === 'ssh' && !pass)) {
                return bot.answerCallbackQuery(query.id, {
                    text: 'Data belum lengkap, silakan selesaikan input terlebih dahulu.',
                    show_alert: true
                }).catch(() => {});
            }

            bot.answerCallbackQuery(query.id).catch(() => {});

            // Cek ulang saldo sebelum eksekusi ke VPS
            const cekDb = readDB();
            if (!cekDb[chatId] || Number(cekDb[chatId].saldo || 0) < totalHarga) {
                delete createSessions[chatId];
                return bot.editMessageText(`❌ <b>Saldo tidak mencukupi!</b> Silakan Top Up terlebih dahulu.`, {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: 'HTML'
                });
            }

            // Hapus sesi agar tidak bisa diklik 2 kali (anti double-click)
            delete createSessions[chatId];

            bot.editMessageText(`⏳ <i>Saldo cukup. Memproses ${type.toUpperCase()} di Paket ${escapeHtml(serverData.nama)}...</i>`, {
                chat_id: chatId,
                message_id: query.message.message_id,
                parse_mode: 'HTML'
            }).catch(() => {});

            const pktLimit = (serverData.limit !== undefined && serverData.limit !== null) ? Number(serverData.limit) : 1;
            const pktQuota = Number(serverData.quota || 0);

            // Buat akun lewat acil-api autoscript (POST /api/v1/accounts/{protokol})
            const command = createAccountCommand(type, {
                username: user, password: pass, days: hari, iplimit: pktLimit, quota_gb: pktQuota,
            });

            try {
                const hasil = await runAccountAction(runRemoteBash, serverData, 'POST',
                    `/api/v1/accounts/${type}`,
                    { username: user, ...(type === 'ssh' ? { password: pass } : {}), days: Number(hari), iplimit: pktLimit, quota_gb: pktQuota },
                    command);

                if (hasil && hasil.status === true && hasil.data) {
                    const freshDb = readDB();
                    if (!freshDb[chatId]) freshDb[chatId] = { saldo: 0, akun: [] };
                    if (!Array.isArray(freshDb[chatId].akun)) freshDb[chatId].akun = [];

                    freshDb[chatId].saldo = Number(freshDb[chatId].saldo || 0) - totalHarga;

                    freshDb[chatId].akun.push({
                        jenis: type.toUpperCase(),
                        username: hasil.data.username,
                        server_id: serverData.id,
                        server_nama: serverData.nama,
                        expired: hasil.data.expired,
                        limit_ip: pktLimit,
                        limit_quota_gb: pktQuota,
                        dibuat_pada: new Date().toISOString(),
                        notif_exp_sent: false,
                        notif_quota_sent: false,
                        notif_ip_sent: false,
                        detail: hasil.data
                    });
                    writeDB(freshDb);

                    const pesan = formatDetailAkun(type, serverData, hasil.data, freshDb[chatId].saldo);

                    const optsSuccess = {
                        parse_mode: 'HTML',
                        disable_web_page_preview: true,
                        reply_markup: {
                            inline_keyboard: [[{ text: '🔙 KEMBALI KE MENU', callback_data: 'cek_join_channel' }]]
                        }
                    };

                                        await bot.editMessageText(pesan, {
                        chat_id: chatId,
                        message_id: query.message.message_id,
                        ...optsSuccess
                    }).catch((err) => {
                        console.error('[ERR EDIT DETAIL AKUN]:', err?.response?.body || err?.message || err);
                    });

                    const uname = query.from.username || freshDb[chatId]?.username || '';
                    const firstName = String(query.from.first_name || `User ${String(chatId).slice(-4)}`);
                    const displayUser = uname
                        ? `@${escapeHtml(uname)}`
                        : escapeHtml(firstName);
                    const srvName = serverData.nama.split('(')[0].trim();
                    const nominalStr = new Intl.NumberFormat('id-ID').format(totalHarga);
                    const waktuWIB = new Date().toLocaleString('id-ID', {
                        timeZone: 'Asia/Jakarta',
                        dateStyle: 'short',
                        timeStyle: 'short'
                    }) + ' WIB';

                    const notifChannel =
                        `<b>Pembelian Akun VPN Berhasil</b>\n` +
                        `<blockquote>` +
                        `├ User    : ${displayUser}\n` +
                        `├ Layanan : <b>${type.toUpperCase()}</b>\n` +
                        `├ Server  : <b>${escapeHtml(srvName)}</b>\n` +
                        `├ Durasi  : ${hari} Hari\n` +
                        `├ Harga   : <b>Rp ${nominalStr}</b>\n` +
                        `└ Waktu   : ${waktuWIB}` +
                        `</blockquote>`;

                    try {
                        await bot.sendMessage(CHANNEL_USERNAME, notifChannel, {
                            parse_mode: 'HTML',
                            reply_markup: {
                                inline_keyboard: [
                                    [{ text: 'Order VPN Otomatis', url: 'https://t.me/ZivpnCilz_bot', style: 'primary' }]
                                ]
                            }
                        });
                    } catch (errCh) {
                        const desc = errCh?.response?.body?.description || errCh?.message || String(errCh);
                        console.error('[ERR NOTIF CHANNEL]:', desc);

                        // Fallback otomatis tanpa properti style jika ditolak Telegram
                        if (/style|button|reply_markup|Bad Request/i.test(desc) && !/chat not found|administrator|rights|member/i.test(desc)) {
                            await bot.sendMessage(CHANNEL_USERNAME, notifChannel, {
                                parse_mode: 'HTML',
                                reply_markup: {
                                    inline_keyboard: [
                                        [{ text: 'Order VPN Otomatis', url: 'https://t.me/ZivpnCilz_bot' }]
                                    ]
                                }
                            }).catch((errFb) => {
                                console.error('[ERR NOTIF CHANNEL FALLBACK]:', errFb?.response?.body?.description || errFb?.message || errFb);
                            });
                        }
                    }

                } else {
                    const errMsg = escapeHtml(hasil?.message || hasil?.raw || 'Respon tidak dikenal dari server.');
                    bot.editMessageText(`❌ <b>Gagal:</b>\n${errMsg}`, {
                        chat_id: chatId,
                        message_id: query.message.message_id,
                        parse_mode: 'HTML'
                    });
                }
            } catch (error) {
                bot.editMessageText(`❌ <b>Error:</b>\n<code>${escapeHtml(error?.message || error)}</code>`, {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: 'HTML'
                });
            }
        }
    });

    // ==========================================
    // 2. INPUT CHAT DARI USER
    // ==========================================
    bot.on('message', async (msg) => {
        const chatId = msg.chat.id;
        const text = msg.text;

        if (!text || text.startsWith('/') || !createSessions[chatId]) return;

        const session = createSessions[chatId];
        const { type, serverData, data } = session;

        const optsCancel = {
            parse_mode: 'HTML',
            reply_markup: {
                inline_keyboard: [[{ text: '❌ BATALKAN', callback_data: 'cancel_create' }]]
            }
        };

        // --- LANGKAH 1: Username & Cek Duplikat Presisi ---
        if (session.step === 1) {
            const cleanUser = text.trim();
            const userRegex = /^[a-zA-Z0-9]{1,12}$/;
            if (!userRegex.test(cleanUser)) {
                return bot.sendMessage(
                    chatId,
                    `❌ <b>Username tidak valid!</b>\n- Pastikan tidak ada spasi\n- Jangan gunakan simbol (@, #, - dll)\n- Maksimal 12 karakter\n\nKetik ulang Username:`,
                    optsCancel
                );
            }

            const loading = await bot.sendMessage(chatId, `⏳ <i>Mengecek ketersediaan username di server...</i>`, { parse_mode: 'HTML' });
            try {
                let isExist;
                if (hasApi(serverData)) {
                    const usage = await callApi(serverData, 'GET', `/api/v1/accounts/${type}/${encodeURIComponent(cleanUser)}/usage`);
                    isExist = Boolean(usage && usage.exists);
                } else {
                    const hasilCek = await runRemoteBash(buildDuplicateCheckCommand(type, cleanUser), serverData);
                    const rawStr = typeof hasilCek === 'string' ? hasilCek : String(hasilCek?.raw || '');
                    isExist = rawStr.trim().includes('ADA');
                }

                if (isExist) {
                    bot.editMessageText(`❌ <b>Username "${escapeHtml(cleanUser)}" terpakai!</b>\nKetik Username lain:`, {
                        chat_id: chatId,
                        message_id: loading.message_id,
                        ...optsCancel
                    });
                    return;
                }

                data.user = cleanUser;

                let nextMsg = `✅ Username tersedia: <b>${escapeHtml(cleanUser)}</b>\n\n`;
                if (type === 'ssh') {
                    session.step = 2;
                    nextMsg += `Silakan ketik <b>Password</b>:`;
                } else {
                    session.step = 3;
                    nextMsg += `Silakan ketik <b>Masa Aktif / Hari</b> (contoh: 30):`;
                }

                bot.editMessageText(nextMsg, {
                    chat_id: chatId,
                    message_id: loading.message_id,
                    ...optsCancel
                });

            } catch (err) {
                bot.editMessageText(`❌ <b>Gagal terhubung ke VPS:</b> <code>${escapeHtml(err?.message || err)}</code>`, {
                    chat_id: chatId,
                    message_id: loading.message_id,
                    parse_mode: 'HTML'
                });
            }
        }

        // --- LANGKAH 2: Khusus Password SSH ---
        else if (session.step === 2) {
            const cleanPass = text.trim();
            if (!/^[a-zA-Z0-9]{1,6}$/.test(cleanPass)) {
                return bot.sendMessage(
                    chatId,
                    `❌ Password hanya boleh huruf & angka (maksimal 6 karakter, tanpa spasi/simbol)! Ketik ulang:`,
                    optsCancel
                );
            }
            data.pass = cleanPass;
            session.step = 3;
            bot.sendMessage(
                chatId,
                `Password: <b>${escapeHtml(data.pass)}</b>\n\nSilakan ketik <b>Masa Aktif / Hari</b> (contoh: 30):`,
                optsCancel
            );
        }

        // --- LANGKAH 3: Hari & Tampilkan Rincian (Konfirmasi) ---
        else if (session.step === 3) {
            const rawHari = text.trim();
            if (!/^\d+$/.test(rawHari)) {
                return bot.sendMessage(chatId, '❌ Hari harus angka bulat minimal 1! Ketik ulang:', optsCancel);
            }
            const hari = parseInt(rawHari, 10);
            if (hari < 1 || hari > 3650) {
                return bot.sendMessage(chatId, '❌ Masa aktif harus antara 1 sampai 3650 hari! Ketik ulang:', optsCancel);
            }

            const db = readDB();
            if (!db[chatId]) {
                delete createSessions[chatId];
                return bot.sendMessage(chatId, '❌ Data pengguna tidak ditemukan. Ketik /start.');
            }

            const { harga, isReseller, persen } = hitungHarga(db[chatId], serverData.harga_per_hari);
            const totalHarga = hari * harga;
            const saldoUser = Number(db[chatId].saldo || 0);

            if (saldoUser < totalHarga) {
                delete createSessions[chatId];
                const formatKurang = new Intl.NumberFormat('id-ID', {
                    style: 'currency',
                    currency: 'IDR'
                }).format(totalHarga - saldoUser);
                return bot.sendMessage(
                    chatId,
                    `❌ <b>SALDO TIDAK CUKUP!</b>\nKurang: <b>${formatKurang}</b>\nSilakan Top Up terlebih dahulu.`,
                    { parse_mode: 'HTML' }
                );
            }

            data.hari = hari;
            data.totalHarga = totalHarga;

            const pktLimit = (serverData.limit !== undefined && serverData.limit !== null) ? Number(serverData.limit) : 1;
            const pktQuotaNum = Number(serverData.quota || 0);
            const pktLimitLabel = pktLimit > 0 ? `${pktLimit} Device` : 'Unlimited';
            const pktQuotaLabel = pktQuotaNum > 0 ? `${pktQuotaNum} GB` : 'Unlimited';
            const rpTotal = new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0 }).format(totalHarga);
            const tagDiskon = isReseller ? ` <i>(👑 Diskon ${persen}%)</i>` : '';

            let rincian = `🧾 <b>𝐊𝐎𝐍𝐅𝐈𝐑𝐌𝐀𝐒𝐈 𝐏𝐄𝐌𝐁𝐄𝐋𝐈𝐀𝐍</b>\n`;
            rincian += `<blockquote>`;
            rincian += `├ ⚡ Layanan  : <b>${type.toUpperCase()}</b>\n`;
            rincian += `├ 🌐 Server   : ${escapeHtml(serverData.nama)}\n`;
            rincian += `├ 👤 Username : <code>${escapeHtml(data.user)}</code>\n`;
            if (type === 'ssh') rincian += `├ 🔑 Password : <code>${escapeHtml(data.pass)}</code>\n`;
            rincian += `├ 📱 Limit IP : ${pktLimitLabel}\n`;
            rincian += `├ 📊 Quota    : ${pktQuotaLabel}\n`;
            rincian += `├ ⏳ Durasi   : ${hari} Hari\n`;
            rincian += `└ 💳 Total    : <b>Rp ${rpTotal}</b>${tagDiskon}`;
            rincian += `</blockquote>\n\n`;
            rincian += `<i>Pastikan data di atas sudah benar. Saldo akan otomatis terpotong setelah Anda melanjutkan.</i>`;

            const optsConfirm = {
                parse_mode: 'HTML',
                reply_markup: {
                    inline_keyboard: [
                        [{ text: 'Lanjut Buat Akun', callback_data: 'exec_create', style: 'success' }],
                        [{ text: 'Batalkan', callback_data: 'cancel_create', style: 'danger' }]
                    ]
                }
            };

            bot.sendMessage(chatId, rincian, optsConfirm);
        }
    });
};