const { hasApi, callApi } = require('./api.js');
const USAGE_CACHE_TTL_MS = 3 * 60 * 1000; // Batas pengecekan ulang ke VPS: 3 menit
const usageCache = new Map();
const pendingUsageFetch = new Map();

function formatCooldown(sec) {
    const s = Math.max(1, Math.ceil(Number(sec || 0)));
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m > 0 && r > 0) return `${m} menit ${r} detik`;
    if (m > 0) return `${m} menit`;
    return `${r} detik`;
}

function getUsageCacheKey(type, username, serverData) {
    const sid = serverData?.id || serverData?.host || 'default';
    return `${sid}:${String(type || '').toUpperCase()}:${String(username || '').toLowerCase()}`;
}

function clearUsageCache(type, username, serverData) {
    usageCache.delete(getUsageCacheKey(type, username, serverData));
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function rpFormat(num) {
    const n = Number(num);
    if (!Number.isFinite(n)) return '0';
    return new Intl.NumberFormat('id-ID', { minimumFractionDigits: 0 }).format(n);
}

function formatBytes(bytes) {
    const b = Number(bytes || 0);
    if (!Number.isFinite(b) || b <= 0) return '0 B';
    const fmt = (v) => Number(v.toFixed(2));
    if (b >= 1099511627776) return `${fmt(b / 1099511627776)} TB`;
    if (b >= 1073741824) return `${fmt(b / 1073741824)} GB`;
    if (b >= 1048576) return `${fmt(b / 1048576)} MB`;
    if (b >= 1024) return `${fmt(b / 1024)} KB`;
    return `${Math.floor(b)} B`;
}

// Konversi berbagai format kuota ("0", 10, "10 GB", "500 MB", "Unlimited") ke Bytes
function parseQuotaToBytes(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    const str = String(raw).trim();
    if (/unlimited|unli/i.test(str)) return 0;

    const match = str.match(/^(\d+(?:\.\d+)?)\s*(tb|gb|mb|kb|b)?$/i);
    if (!match) return null;

    const val = parseFloat(match[1]);
    if (!Number.isFinite(val) || val <= 0) return 0;

    const unit = (match[2] || 'gb').toLowerCase();
    const mult = {
        b: 1,
        kb: 1024,
        mb: 1048576,
        gb: 1073741824,
        tb: 1099511627776
    };
    return Math.round(val * (mult[unit] || 1073741824));
}

function resolveQuotaInfo(data, serverData) {
    // 1. Tentukan batas kuota (prioritas: bytes aktual dari VPS -> data.quota -> serverData.quota)
    let limitBytes = null;
    if (data.quota_limit !== undefined && data.quota_limit !== null && Number.isFinite(Number(data.quota_limit))) {
        limitBytes = Math.max(0, Number(data.quota_limit));
    } else {
        limitBytes = parseQuotaToBytes(data.quota);
        if (limitBytes === null) limitBytes = parseQuotaToBytes(data.limit_quota_gb);
        if (limitBytes === null) limitBytes = parseQuotaToBytes(serverData?.quota);
        if (limitBytes === null) limitBytes = 0;
    }

    // 2. Tentukan pemakaian kuota aktual (dalam Bytes)
    let usedBytes = 0;
    if (data.quota_used !== undefined && data.quota_used !== null && Number.isFinite(Number(data.quota_used))) {
        usedBytes = Math.max(0, Number(data.quota_used));
    } else if (data.usage_bytes !== undefined && data.usage_bytes !== null && Number.isFinite(Number(data.usage_bytes))) {
        usedBytes = Math.max(0, Number(data.usage_bytes));
    } else if (data.usage !== undefined && data.usage !== null) {
        const parsedUsage = parseQuotaToBytes(data.usage);
        usedBytes = parsedUsage !== null ? parsedUsage : 0;
    }

    const usedText = formatBytes(usedBytes);

        if (limitBytes > 0) {
        const limitText = formatBytes(limitBytes);
        const remainBytes = Math.max(0, limitBytes - usedBytes);
        const remainText = formatBytes(remainBytes);

        return {
            isUnlimited: false,
            limitText,
            usageLine: `${usedText}/${limitText}`,
            remainText,
            isExceeded: usedBytes >= limitBytes
        };
    }

    return {
        isUnlimited: true,
        limitText: 'Unlimited',
        usageLine: `${usedText}/Unlimited`,
        remainText: 'Unlimited',
        isExceeded: false
    };
}

function resolveIpLimitText(data, serverData) {
    const raw = (data.ip_limit !== undefined && data.ip_limit !== null && data.ip_limit !== '')
        ? data.ip_limit
        : ((data.iplimit !== undefined && data.iplimit !== null && data.iplimit !== '')
            ? data.iplimit
            : serverData?.limit);

    if (raw === undefined || raw === null || raw === '') return 'Unlimited';
    if (/unlimited|unli/i.test(String(raw))) return 'Unlimited';

    const num = parseInt(String(raw).replace(/[^0-9]/g, ''), 10);
    if (!Number.isFinite(num) || num <= 0) return 'Unlimited';
    return `${num} IP`;
}

function resolveLoginIpInfo(data, serverData) {
    const rawLim = (data.ip_limit !== undefined && data.ip_limit !== null && data.ip_limit !== '')
        ? data.ip_limit
        : ((data.iplimit !== undefined && data.iplimit !== null && data.iplimit !== '')
            ? data.iplimit
            : serverData?.limit);

    let limitNum = 0;
    if (rawLim !== undefined && rawLim !== null && rawLim !== '' && !/unlimited|unli/i.test(String(rawLim))) {
        const parsed = parseInt(String(rawLim).replace(/[^0-9]/g, ''), 10);
        if (Number.isFinite(parsed) && parsed > 0) limitNum = parsed;
    }

    const hasActive = data.ip_active !== undefined && data.ip_active !== null && Number.isFinite(Number(data.ip_active));
    const activeNum = hasActive ? Math.max(0, parseInt(data.ip_active, 10)) : 0;

        const loginLine = limitNum > 0
        ? `${activeNum}/${limitNum} IP`
        : `${activeNum}/Unlimited`;

    return {
        hasActive,
        activeNum,
        limitNum,
        loginLine,
        isExceeded: limitNum > 0 && activeNum > limitNum
    };
}

function resolveMasaAktif(data, isTrial) {
    if (isTrial) {
        if (data.expired && /menit/i.test(String(data.expired))) {
            return String(data.expired).trim();
        }
        return '30 Menit';
    }
    if (data.masa_aktif || data.days_added) {
        return `${data.masa_aktif || data.days_added} Hari`;
    }
    // Hitung sisa hari otomatis saat user membuka detail akun lama (format YYYY-MM-DD)
    if (data.expired && /^\d{4}-\d{2}-\d{2}$/.test(String(data.expired))) {
        const todayWIB = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Jakarta',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).format(new Date());
        const diffMs = new Date(`${data.expired}T00:00:00Z`) - new Date(`${todayWIB}T00:00:00Z`);
        const diffDays = Math.ceil(diffMs / 86400000);
        if (diffDays <= 0) return 'Expired';
        return `Sisa ${diffDays} Hari`;
    }
    return '-';
}

// ==========================================
// AMBIL USAGE QUOTA & LOGIN IP CEPAT + CACHE 3 MENIT
// ==========================================
async function fetchUsageQuota(type, username, serverData, runRemoteBash, forceRefresh = false) {
    const proto = String(type || '').toUpperCase();
    if (!['SSH', 'VMESS', 'VLESS', 'TROJAN'].includes(proto)) return null;
    if (!/^[a-zA-Z0-9._-]{1,32}$/.test(String(username || ''))) return null;
    if (!serverData || (typeof runRemoteBash !== 'function' && !hasApi(serverData))) return null;

    const cacheKey = getUsageCacheKey(proto, username, serverData);
    const now = Date.now();

    // 1. Cek cache 3 menit (0 beban ke VPS jika user klik ulang dalam 3 menit)
    if (!forceRefresh) {
        const cached = usageCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
            return {
                ...cached.data,
                from_cache: true,
                retry_after_sec: Math.max(1, Math.ceil((cached.expiresAt - now) / 1000))
            };
        }
    }

    // 2. Anti double-click: jika request akun yang sama sedang berjalan, gabungkan promise-nya
    if (pendingUsageFetch.has(cacheKey)) {
        return pendingUsageFetch.get(cacheKey);
    }

    const script = `
PROTO="${proto}"
U="${username}"
EXISTS="false"
EXP=""
LOCKED="false"
QLIM=0
QUSED=0
IPLIM=0
IPACT=0

if [ "$PROTO" = "SSH" ]; then
  if id -- "$U" >/dev/null 2>&1; then
    EXISTS="true"
    ERAW=$(LC_ALL=C chage -l "$U" 2>/dev/null | awk -F': ' '/Account expires/ {print $2; exit}')
    if [ -n "$ERAW" ] && [ "$ERAW" != "never" ]; then
      EXP=$(LC_ALL=C date -d "$ERAW" +%Y-%m-%d 2>/dev/null || echo "")
    fi
    PST=$(LC_ALL=C passwd -S "$U" 2>/dev/null | awk '{print $2}')
    [ "$PST" = "L" ] || [ "$PST" = "LK" ] && LOCKED="true"

    # 1x ps untuk Dropbear + OpenSSH (tanpa loop subshell)
    PS_OUT=$(ps -eo pid=,ppid=,comm=,args= 2>/dev/null)
    read -r SSH_CNT DB_PIDS <<< "$(printf '%s\\n' "$PS_OUT" | awk -v target="$U" '
      {
        pid=$1; ppid=$2; comm=tolower($3); cmd="";
        for (i=4; i<=NF; i++) cmd = cmd (i==4 ? "" : " ") $i;
        if (comm == "dropbear" && ppid != 1) {
          db = db " " pid;
        } else if (comm == "sshd" || comm == "sshd-session") {
          if (ppid == 1) listener[pid] = 1;
          if (cmd ~ /@/) has_sess[ppid] = 1;
          n++; pids[n]=pid; ppids[n]=ppid; cmds[n]=cmd;
        }
      }
      END {
        sc = 0;
        for (i=1; i<=n; i++) {
          if (listener[ppids[i]]) {
            split(cmds[i], p, /[[:space:]]+/);
            u = p[2];
            if (u != "" && u !~ /^\\[/) {
              is_tty = (u ~ /@/) ? 1 : 0;
              sub(/@.*/, "", u);
              if (u == target && (is_tty || has_sess[pids[i]])) sc++;
            }
          }
        }
        gsub(/^ +| +$/, "", db);
        print sc, db;
      }
    ')"
    case "$SSH_CNT" in ''|*[!0-9]*) SSH_CNT=0 ;; esac

    # Cek Dropbear HANYA jika ada proses dropbear aktif (hemat CPU & IO)
    DB_CNT=0
    if [ -n "$DB_PIDS" ]; then
      LOG_FILES=()
      [ -r /var/log/auth.log ] && LOG_FILES+=(/var/log/auth.log)
      [ -r /var/log/auth.log.1 ] && LOG_FILES+=(/var/log/auth.log.1)
      [ -r /var/log/secure ] && LOG_FILES+=(/var/log/secure)

      DB_LOGS=""
      if (( \${#LOG_FILES[@]} > 0 )) && LC_ALL=C grep -Fqm 1 "dropbear[" "\${LOG_FILES[@]}" 2>/dev/null; then
        DB_LOGS=$(LC_ALL=C grep -Fh "for '$U'" "\${LOG_FILES[@]}" 2>/dev/null)
      elif command -v journalctl >/dev/null 2>&1; then
        DB_LOGS=$(journalctl -t dropbear --since "24 hours ago" -n 1500 --no-pager 2>/dev/null | LC_ALL=C grep -F "for '$U'")
      fi

      if [ -n "$DB_LOGS" ]; then
        DB_CNT=$(printf '%s\\n' "$DB_LOGS" | awk -v pids=" $DB_PIDS " '
          tolower($0) ~ /auth succeeded/ {
            if (match($0, /dropbear\\[[0-9]+\\]:/)) {
              p = substr($0, RSTART + 9, RLENGTH - 11);
              if (index(pids, " " p " ") > 0) seen[p] = 1;
            }
          }
          END { c = 0; for (k in seen) c++; print c }
        ')
      fi
    fi

    OVPN_CNT=0
    for OLOG in /etc/openvpn/server/openvpn-tcp.log /etc/openvpn/server/openvpn-udp.log; do
      if [ -r "$OLOG" ]; then
        C=$(awk -F',' -v u="$U" '$1 == "CLIENT_LIST" && $2 == u {c++} END {print c+0}' "$OLOG")
        OVPN_CNT=$((OVPN_CNT + C))
      fi
    done

    IPACT=$((SSH_CNT + DB_CNT + OVPN_CNT))
  fi

  [ -r "/etc/kyt/limit/ssh/quota/$U" ] && { IFS= read -r QLIM < "/etc/kyt/limit/ssh/quota/$U"; QLIM="\${QLIM//[^0-9]/}"; }
  [ -r "/etc/limit/ssh/$U" ] && { IFS= read -r QUSED < "/etc/limit/ssh/$U"; QUSED="\${QUSED//[^0-9]/}"; }
  [ -r "/etc/kyt/limit/ssh/ip/$U" ] && { IFS= read -r IPLIM < "/etc/kyt/limit/ssh/ip/$U"; IPLIM="\${IPLIM//[^0-9]/}"; }
else
  case "$PROTO" in
    VMESS)  MK="###"; DIR="vmess";  DB="/etc/vmess/.vmess.db" ;;
    VLESS)  MK="#&";  DIR="vless";  DB="/etc/vless/.vless.db" ;;
    TROJAN) MK="#!";  DIR="trojan"; DB="/etc/trojan/.trojan.db" ;;
  esac

  if [ -r /etc/xray/config.json ]; then
    CINFO=$(awk -v mk="$MK" -v u="$U" '
      { sub(/\\r$/, "") }
      $1 == mk && $2 == u {
        e = $3; lk = 0;
        if (getline nl > 0) { if (nl ~ /LOCKED/) lk = 1 }
        print e "\\t" lk;
        exit;
      }
    ' /etc/xray/config.json)
    if [ -n "$CINFO" ]; then
      EXISTS="true"
      EXP="\${CINFO%%	*}"
      [ "\${CINFO##*	}" = "1" ] && LOCKED="true"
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

  [ -r "/etc/$DIR/$U" ] && { IFS= read -r QLIM < "/etc/$DIR/$U"; QLIM="\${QLIM//[^0-9]/}"; }
  [ -r "/etc/limit/$DIR/$U" ] && { IFS= read -r QUSED < "/etc/limit/$DIR/$U"; QUSED="\${QUSED//[^0-9]/}"; }
  [ -r "/etc/kyt/limit/$DIR/ip/$U" ] && { IFS= read -r IPLIM < "/etc/kyt/limit/$DIR/ip/$U"; IPLIM="\${IPLIM//[^0-9]/}"; }

  # Pre-filter cepat grep -F sebelum awk (3 menit terakhir, sinkron dengan cekvmess)
  ACCESS_LOG="/var/log/xray/access.log"
  if [ -r "$ACCESS_LOG" ]; then
    CUTOFF=$(date -d "180 seconds ago" +"%Y/%m/%d %H:%M:%S" 2>/dev/null || echo "")
    IPACT=$(tail -n 3000 "$ACCESS_LOG" 2>/dev/null | LC_ALL=C grep -F "email: $U" | awk -v u="$U" -v cutoff="$CUTOFF" '
      /accepted/ {
        ts = $1 " " $2;
        gsub(/-/, "/", ts);
        sub(/\\..*/, "", ts);
        if (cutoff != "" && ts < cutoff) next;

        email = "";
        for (i = 1; i <= NF; i++) {
          if ($i == "email:" && i < NF) { email = $(i+1); break; }
        }
        if (email != u) next;

        ip = "";
        for (i = 1; i <= NF; i++) {
          if ($i == "from" && i < NF) {
            raw = $(i+1);
            sub(/^(tcp|udp):/, "", raw);
            if (raw ~ /^\\[/) {
              sub(/^\\[/, "", raw);
              sub(/\\].*/, "", raw);
              ip = raw;
            } else {
              sub(/:.*/, "", raw);
              n = split(raw, oct, ".");
              if (n == 4) ip = oct[1] "." oct[2];
              else ip = raw;
            }
            break;
          }
        }
        if (ip != "") seen[ip] = 1;
      }
      END { c = 0; for (k in seen) c++; print c }
    ')
  fi
fi

case "$QLIM"  in ''|*[!0-9]*) QLIM=0  ;; esac
case "$QUSED" in ''|*[!0-9]*) QUSED=0 ;; esac
case "$IPLIM" in ''|*[!0-9]*) IPLIM=0 ;; esac
case "$IPACT" in ''|*[!0-9]*) IPACT=0 ;; esac

printf '{"status":true,"exists":%s,"expired":"%s","locked":%s,"quota_limit":%s,"quota_used":%s,"ip_limit":%s,"ip_active":%s}\\n' \\
  "$EXISTS" "$EXP" "$LOCKED" "$QLIM" "$QUSED" "$IPLIM" "$IPACT"
`;

    const reqPromise = (async () => {
        try {
            const res = hasApi(serverData)
                ? await callApi(serverData, 'GET', `/api/v1/accounts/${proto.toLowerCase()}/${encodeURIComponent(username)}/usage`)
                : await runRemoteBash(`echo '${Buffer.from(script, 'utf8').toString('base64')}' | base64 -d | bash`, serverData);
            let parsed = null;

            if (res && typeof res === 'object' && res.status === true) {
                parsed = res;
            } else {
                const raw = typeof res === 'string' ? res : String(res?.raw || '');
                const idx = raw.indexOf('{');
                if (idx !== -1) parsed = JSON.parse(raw.slice(idx).trim());
            }

            if (parsed && parsed.status === true) {
                // Bersihkan entri cache kadaluarsa jika map sudah besar
                if (usageCache.size > 300) {
                    const t = Date.now();
                    for (const [k, v] of usageCache.entries()) {
                        if (v.expiresAt <= t) usageCache.delete(k);
                    }
                }
                const savedAt = Date.now();
                usageCache.set(cacheKey, {
                    data: parsed,
                    fetchedAt: savedAt,
                    expiresAt: savedAt + USAGE_CACHE_TTL_MS
                });
                return { ...parsed, from_cache: false, retry_after_sec: 0 };
            }
            return null;
        } catch {
            return null;
        } finally {
            pendingUsageFetch.delete(cacheKey);
        }
    })();

    pendingUsageFetch.set(cacheKey, reqPromise);
    return reqPromise;
}

// ==========================================
// FORMAT DETAIL AKUN (SSH, VMESS, VLESS, TROJAN)
// ==========================================
function formatDetailAkun(type, serverData, data, sisaSaldo = null, isTrial = false, customTitle = null, saldoTerpotong = null) {
    const jenis = String(type || '').toLowerCase();
    const srv = serverData || {};
    const d = data || {};

    const rawNamaServer = String(srv.nama || srv.id || '-');
    const namaServer = isTrial ? rawNamaServer.split('(')[0].trim() : rawNamaServer;

    const domain = d.domain || srv.domain || '-';
    const provider = d.provider || d.isp || srv.provider || '-';
    const country = d.country || d.city || namaServer;
    const username = d.username || '-';
    const expired = d.expired || '-';
        const ipLimitText = resolveIpLimitText(d, srv);
    const loginIpInfo = resolveLoginIpInfo(d, srv);
    const quotaInfo = resolveQuotaInfo(d, srv);
    const masaAktif = resolveMasaAktif(d, isTrial);

    const statusLine = d.locked === true
        ? `⚠️Status    : <b>Terkunci (Melebihi Limit)</b>\n`
        : (quotaInfo.isExceeded
            ? `⚠️Status    : <b>Kuota Habis</b>\n`
            : (loginIpInfo.isExceeded ? `⚠️Status    : <b>Melebihi Batas IP</b>\n` : ''));

    // ==========================================
    // FORMAT KHUSUS SSH
    // ==========================================
    if (jenis === 'ssh') {
        const password = d.password || '-';
        const nsDomain = String(d.nsdomain || d.sldomain || '').trim();
        const pubKey = String(d.pubkey || '').trim();
        const defaultExt = isTrial ? 'txt' : 'html';
        const docLink = d.doc_link || `https://${domain}:81/ssh-${username}.${defaultExt}`;
        const wsPayload = d.ws_payload || `GET / HTTP/1.1[crlf]Host: [host][crlf]Connection: Upgrade[crlf]User-Agent: [ua][crlf]Upgrade: websocket[crlf][crlf]`;
        const headerTitle = customTitle
            ? escapeHtml(customTitle)
            : (isTrial ? '✨TRIAL SSH✨' : '✨PREMIUM SSH✨');

        let pesan = `🧿───────────────────🧿\n`;
        pesan += `        <b>${headerTitle}</b>\n`;
        pesan += `🔹 Informasi Akun Anda\n`;
        pesan += `┌─────────────────────\n`;
        pesan += `│Username   : <code>${escapeHtml(username)}</code>\n`;
        pesan += `│Password   : <code>${escapeHtml(password)}</code>\n`;
        pesan += `│Provider   : ${escapeHtml(provider)}\n`;
        pesan += `│Country    : ${escapeHtml(country)}\n`;
        pesan += `│Domain     : <code>${escapeHtml(domain)}</code>\n`;
        if (nsDomain) pesan += `│NSDomain   : <code>${escapeHtml(nsDomain)}</code>\n`;
        if (pubKey) pesan += `│Pub Key    : <code>${escapeHtml(pubKey)}</code>\n`;
        pesan += `│Dropbear   : 109, 143\n`;
        pesan += `│SSH WS     : 80, 7788, 8181, 8282\n`;
        pesan += `│SSL/TLS    : 443, 8443, 8880\n`;
        pesan += `│OpenVPN    : 990, 1194, 2200, 2086\n`;
        pesan += `│UDP Custom : 1-65535\n`;
        pesan += `│Proxy Squid: 3128\n`;
        pesan += `│BadVPN UDP : 7100, 7300\n`;
        pesan += `└─────────────────────\n`;
        pesan += `🫧HTTP CUSTOM WS\n`;
        pesan += `<code>${escapeHtml(domain)}:80@${escapeHtml(username)}:${escapeHtml(password)}</code>\n`;
        pesan += `🧿───────────────────🧿\n`;
        pesan += `🫧Payload WS/WSS:\n`;
        pesan += `<code>${escapeHtml(wsPayload)}</code>\n`;
        pesan += `🧿───────────────────🧿\n`;
        pesan += `🫧Save Account:\n`;
        pesan += `${escapeHtml(docLink)}\n`;
        pesan += `🧿───────────────────🧿\n`;
                pesan += `🚀IP Limit  : <b>${escapeHtml(loginIpInfo.loginLine)}</b>\n`;
        pesan += `📊Quota     : <b>${escapeHtml(quotaInfo.usageLine)}</b>\n`;
        if (statusLine) pesan += statusLine;        
        pesan += `⏳Masa Aktif: ${escapeHtml(masaAktif)}\n`;
        pesan += `📆Expired On: ${escapeHtml(expired)}\n`;
        pesan += `🌐@AcilOffcial\n`;
        pesan += `🧿───────────────────🧿\n`;
        pesan += `♨ᵗᵉʳⁱᵐᵃᵏᵃˢⁱʰ ᵗᵉˡᵃʰ ᵐᵉⁿᵍᵍᵘⁿᵃᵏᵃⁿ ˡᵃʸᵃⁿᵃⁿ ᵏᵃᵐⁱ♨`;

        if (!isTrial) {
            if (saldoTerpotong !== null && saldoTerpotong !== undefined && Number.isFinite(Number(saldoTerpotong))) {
                pesan += `\n\n💸 <i>Saldo terpotong: Rp ${rpFormat(saldoTerpotong)}</i>`;
            }
            if (sisaSaldo !== null && sisaSaldo !== undefined && Number.isFinite(Number(sisaSaldo))) {
                pesan += `\n💰 <i>Sisa Saldo: Rp ${rpFormat(sisaSaldo)}</i>`;
            }
        }
        return pesan.trim();
    }

    // ==========================================
    // FORMAT KHUSUS V2RAY (VMESS, VLESS, TROJAN)
    // ==========================================
    const uuid = d.uuid || '-';
    const docLink = d.doc_link || `https://${domain}:81/${jenis}-${username}.txt`;
    const headerTitle = customTitle
        ? escapeHtml(customTitle)
        : (isTrial ? `✨TRIAL ${jenis.toUpperCase()}✨` : `✨PREMIUM ${jenis.toUpperCase()}✨`);

    const pathWS = d.ws_path || (jenis === 'trojan' ? '/trojan-ws' : `/${jenis}`);
    const serviceGrpc = d.grpc_service || `${jenis}-grpc`;

    let pesan = `🧿───────────────────🧿\n`;
    pesan += `        <b>${headerTitle}</b>\n`;
    pesan += `🔹 Informasi Akun Anda\n`;
    pesan += `┌─────────────────────\n`;
    pesan += `│Remarks    : <code>${escapeHtml(username)}</code>\n`;
    pesan += `│Provider   : ${escapeHtml(provider)}\n`;
    pesan += `│Country    : ${escapeHtml(country)}\n`;
    pesan += `│Domain     : <code>${escapeHtml(domain)}</code>\n`;
    pesan += `│Port TLS   : 443\n`;
    if (jenis !== 'trojan') pesan += `│Port NTLS  : 80, 8080, 8880\n`;
    pesan += `│Port gRPC  : 443\n`;
    pesan += `│Key/UUID   : <code>${escapeHtml(uuid)}</code>\n`;
    if (jenis === 'vmess') pesan += `│AlterId    : 0\n│Security   : auto\n`;
    if (jenis === 'vless') pesan += `│Encryption : none\n`;
    pesan += `│Network    : ws / grpc\n`;
    pesan += `│Path WS    : <code>${escapeHtml(pathWS)}</code>\n`;
    pesan += `│ServiceName: <code>${escapeHtml(serviceGrpc)}</code>\n`;
    pesan += `└─────────────────────\n`;

    if (jenis === 'vmess' || jenis === 'vless') {
        if (d.tls_payload) {
            pesan += `🫧Link TLS:\n<code>${escapeHtml(d.tls_payload)}</code>\n`;
        }
        if (d.ntls_payload) {
            pesan += `🧿───────────────────🧿\n`;
            pesan += `🫧Link Non-TLS:\n<code>${escapeHtml(d.ntls_payload)}</code>\n`;
        }
        if (d.grpc_payload) {
            pesan += `🧿───────────────────🧿\n`;
            pesan += `🫧Link gRPC:\n<code>${escapeHtml(d.grpc_payload)}</code>\n`;
        }
    } else if (jenis === 'trojan') {
        if (d.ws_payload) {
            pesan += `🫧Link WS:\n<code>${escapeHtml(d.ws_payload)}</code>\n`;
        }
        if (d.grpc_payload) {
            pesan += `🧿───────────────────🧿\n`;
            pesan += `🫧Link gRPC:\n<code>${escapeHtml(d.grpc_payload)}</code>\n`;
        }
    }

    pesan += `🧿───────────────────🧿\n`;
    pesan += `🫧Save Account:\n`;
    pesan += `${escapeHtml(docLink)}\n`;
    pesan += `🧿───────────────────🧿\n`;
            pesan += `🚀IP Limit  : <b>${escapeHtml(loginIpInfo.loginLine)}</b>\n`;
        pesan += `📊Quota     : <b>${escapeHtml(quotaInfo.usageLine)}</b>\n`;
        if (statusLine) pesan += statusLine;
    pesan += `⏳Masa Aktif: ${escapeHtml(masaAktif)}\n`;
    pesan += `📆Expired On: ${escapeHtml(expired)}\n`;
    pesan += `🌐@AcilOffcial\n`;
    pesan += `🧿───────────────────🧿\n`;
    pesan += `♨ᵗᵉʳⁱᵐᵃᵏᵃˢⁱʰ ᵗᵉˡᵃʰ ᵐᵉⁿᵍᵍᵘⁿᵃᵏᵃⁿ ˡᵃʸᵃⁿᵃⁿ ᵏᵃᵐⁱ♨`;

    if (!isTrial) {
        if (saldoTerpotong !== null && saldoTerpotong !== undefined && Number.isFinite(Number(saldoTerpotong))) {
            pesan += `\n\n💸 <i>Saldo terpotong: Rp ${rpFormat(saldoTerpotong)}</i>`;
        }
        if (sisaSaldo !== null && sisaSaldo !== undefined && Number.isFinite(Number(sisaSaldo))) {
            pesan += `\n💰 <i>Sisa Saldo: Rp ${rpFormat(sisaSaldo)}</i>`;
        }
    }
    return pesan.trim();
}

// ==========================================
// FORMAT KHUSUS RENEW (PERPANJANG AKUN AKTIF)
// ==========================================
function formatRenewAkun(type, serverData, data, hari, saldoTerpotong, sisaSaldo) {
    const jenis = String(type || '').toUpperCase();
    const srv = serverData || {};
    const d = data || {};
    const namaServer = String(srv.nama || srv.id || '-').split('(')[0].trim();
    const tambahanHari = d.days_added || hari || 0;
    const quotaInfo = resolveQuotaInfo(d, srv);

    let pesan = `🧿───────────────────🧿\n`;
    pesan += `      <b>✨RENEW ${escapeHtml(jenis)} SUKSES✨</b>\n`;
    pesan += `🔹 Informasi Perpanjangan\n`;
    pesan += `┌─────────────────────\n`;
    pesan += `│Layanan    : ${escapeHtml(jenis)}\n`;
    pesan += `│Server     : ${escapeHtml(namaServer)}\n`;
    pesan += `│Username   : <code>${escapeHtml(d.username || '-')}</code>\n`;
    pesan += `│Tambahan   : +${escapeHtml(tambahanHari)} Hari\n`;
    pesan += `│Usage Quota: ${escapeHtml(quotaInfo.usageLine)}\n`;
    pesan += `│Expired    : <b>${escapeHtml(d.expired || '-')}</b>\n`;
    pesan += `└─────────────────────\n`;
    pesan += `<i>*Limit IP & Quota tetap mengikuti paket awal.</i>\n`;
    pesan += `🧿───────────────────🧿\n`;
    pesan += `💸Saldo Terpotong: Rp ${rpFormat(saldoTerpotong)}\n`;
    pesan += `💰Sisa Saldo     : Rp ${rpFormat(sisaSaldo)}\n`;
    pesan += `🌐@AcilOffcial\n`;
    pesan += `🧿───────────────────🧿\n`;
    pesan += `♨ᵗᵉʳⁱᵐᵃᵏᵃˢⁱʰ ᵗᵉˡᵃʰ ᵐᵉⁿᵍᵍᵘⁿᵃᵏᵃⁿ ˡᵃʸᵃⁿᵃⁿ ᵏᵃᵐⁱ♨`;

    return pesan;
}

module.exports = {
    formatDetailAkun,
    formatRenewAkun,
    fetchUsageQuota,
    clearUsageCache,
    formatCooldown,
    formatBytes,
    escapeHtml
};