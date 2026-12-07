import $ from '@/core/app';
import { HTTP } from '@/vendor/open-api';
import { SUBS_KEY } from '@/constants';
import getFs from '@/runtime/fs';
import getPath from '@/runtime/path';
import getDns from '@/runtime/dns';
import {
    getFlowHeaders,
    getRmainingDays,
    parseFlowHeaders,
} from '@/utils/flow';
import {
    getDataBasePath,
    runWithUserContext,
    writeFileAtomic,
} from '@/utils/user-store';
import { getUserById } from '@/utils/auth';

const USER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_API_BASE = 'https://api.telegram.org';
const runningUsers = new Set();
let schedulerStarted = false;

function isPrivateNotifyUrlAllowedByEnv() {
    try {
        const val = eval('process.env.SUB_STORE_ALLOW_PRIVATE_NOTIFY_URL');
        return ['true', '1', 'yes', 'on'].includes(
            String(val || '')
                .trim()
                .toLowerCase(),
        );
    } catch {
        return false;
    }
}

function normalizeHostLiteral(hostname) {
    return String(hostname || '')
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/%.*$/, '')
        .replace(/\.+$/, '');
}

function parseIpv4Octets(ip) {
    const match = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!match) return null;
    const octets = match.slice(1).map(Number);
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        return null;
    }
    return octets;
}

function extractMappedIpv4(ipv6) {
    const lower = ipv6.toLowerCase();
    if (!lower.startsWith('::ffff:')) return null;
    const rest = lower.slice('::ffff:'.length);
    if (rest.includes('.')) {
        return parseIpv4Octets(rest);
    }
    const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (!hexMatch) return null;
    const hi = parseInt(hexMatch[1], 16);
    const lo = parseInt(hexMatch[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function isPrivateIpv4Octets(octets) {
    if (!octets) return false;
    const [a, b, c] = octets;
    return (
        a === 0 ||
        a === 10 ||
        (a === 100 && b >= 64 && b <= 127) ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 0 && c === 0) ||
        (a === 192 && b === 168) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
    );
}

function isPrivateOrReservedIp(rawIp) {
    const ip = normalizeHostLiteral(rawIp);
    if (!ip) return true;
    const v4 = parseIpv4Octets(ip);
    if (v4) return isPrivateIpv4Octets(v4);

    if (ip.includes(':')) {
        const mappedV4 = extractMappedIpv4(ip);
        if (mappedV4) return isPrivateIpv4Octets(mappedV4);
        if (ip === '::' || ip === '::1') return true;
        if (
            /^f[cd][0-9a-f]{2}:/i.test(ip) ||
            /^fe[89ab][0-9a-f]:/i.test(ip) ||
            /^ff[0-9a-f]{2}:/i.test(ip)
        ) {
            return true;
        }
    }
    return false;
}

function isCloudMetadataHost(rawHost) {
    const h = normalizeHostLiteral(rawHost);
    if (!h) return true;
    if (
        [
            '169.254.169.254',
            '100.100.100.200',
            'metadata.google.internal',
            'metadata.goog',
            'metadata',
            'fd00:ec2::254',
        ].includes(h)
    ) {
        return true;
    }
    const mappedV4 = extractMappedIpv4(h);
    if (mappedV4) {
        const dotted = mappedV4.join('.');
        if (dotted === '169.254.169.254' || dotted === '100.100.100.200') {
            return true;
        }
    }
    return false;
}

function assertAllowedHost(hostname, { allowPrivateHosts = false, code, label }) {
    const h = normalizeHostLiteral(hostname);
    if (!h || isCloudMetadataHost(h)) {
        throw makeError(400, code, `${label} 不允许指向云元数据或无效主机`);
    }
    if (allowPrivateHosts || isPrivateNotifyUrlAllowedByEnv()) {
        return;
    }
    if (
        h === 'localhost' ||
        h.endsWith('.localhost') ||
        h.endsWith('.local') ||
        h.endsWith('.internal') ||
        h.endsWith('.home.arpa') ||
        isPrivateOrReservedIp(h) ||
        (!h.includes(':') && !h.includes('.'))
    ) {
        throw makeError(
            400,
            code,
            `${label} 不允许指向本机或内网地址`,
        );
    }
}

async function assertResolvedHostPublic(hostname, { allowPrivateHosts = false, code, label }) {
    if (allowPrivateHosts || isPrivateNotifyUrlAllowedByEnv()) {
        return;
    }
    const h = normalizeHostLiteral(hostname);
    if (parseIpv4Octets(h) || h.includes(':')) {
        if (isPrivateOrReservedIp(h)) {
            throw makeError(400, code, `${label} 不允许指向本机或内网地址`);
        }
        return;
    }
    const dns = getDns();
    if (!dns?.promises?.lookup) return;
    let records = [];
    try {
        records = await dns.promises.lookup(h, { all: true });
    } catch {
        return;
    }
    for (const rec of records) {
        if (
            isCloudMetadataHost(rec.address) ||
            isPrivateOrReservedIp(rec.address)
        ) {
            throw makeError(
                400,
                code,
                `${label} 解析到了本机或内网地址，已被安全策略拦截`,
            );
        }
    }
}

function makeError(statusCode, code, message) {
    const err = new Error(message);
    err.statusCode = statusCode;
    err.code = code;
    return err;
}

function getDefaultNotifyConfig() {
    return {
        version: 1,
        enabled: false,
        botToken: '',
        chatId: '',
        apiBaseUrl: DEFAULT_API_BASE,
        proxy: '',
        trafficThresholdPct: 85,
        expireWarningDays: 3,
        alertOnFetchError: false,
        checkIntervalMinutes: 360,
        cooldownHours: 24,
        lastCheckAt: null,
        lastSummary: null,
        alertHistory: {},
    };
}

function getNotifyFilePath(userId) {
    if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) {
        throw makeError(400, 'INVALID_USER_ID', `无效用户 ID: ${userId}`);
    }
    const path = getPath();
    return path
        ? path.join(getDataBasePath(), 'users', userId, 'notify.json')
        : `${getDataBasePath()}/users/${userId}/notify.json`;
}

function clampInt(val, min, max, fallback) {
    if (val === undefined || val === null || val === '') return fallback;
    const num = Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizeApiBaseUrl(
    raw,
    { strict = false, allowPrivateHosts = false } = {},
) {
    const trimmed = String(raw || '').trim().replace(/\/+$/, '');
    if (!trimmed) return DEFAULT_API_BASE;
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        if (strict) {
            throw makeError(
                400,
                'INVALID_API_BASE_URL',
                'Telegram API 地址格式无效',
            );
        }
        return DEFAULT_API_BASE;
    }
    if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash
    ) {
        if (strict) {
            throw makeError(
                400,
                'INVALID_API_BASE_URL',
                'Telegram API 地址必须为合法的 http:// 或 https:// 基础地址（不含凭据和查询参数）',
            );
        }
        return DEFAULT_API_BASE;
    }
    try {
        assertAllowedHost(parsed.hostname, {
            allowPrivateHosts,
            code: 'INVALID_API_BASE_URL',
            label: 'Telegram API 地址',
        });
    } catch (err) {
        if (strict) throw err;
        return DEFAULT_API_BASE;
    }
    return trimmed;
}

function normalizeNotifyProxy(
    raw,
    { strict = false, allowPrivateHosts = false } = {},
) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        if (strict) {
            throw makeError(400, 'INVALID_NOTIFY_PROXY', '通知代理地址格式无效');
        }
        return '';
    }
    if (
        ![
            'http:',
            'https:',
            'socks:',
            'socks4:',
            'socks4a:',
            'socks5:',
            'socks5h:',
        ].includes(parsed.protocol)
    ) {
        if (strict) {
            throw makeError(
                400,
                'INVALID_NOTIFY_PROXY',
                '通知代理仅支持 http/https/socks 协议',
            );
        }
        return '';
    }
    try {
        assertAllowedHost(parsed.hostname, {
            allowPrivateHosts,
            code: 'INVALID_NOTIFY_PROXY',
            label: '通知代理地址',
        });
    } catch (err) {
        if (strict) throw err;
        return '';
    }
    return trimmed;
}

function validateBotToken(token) {
    const clean = String(token || '').trim();
    if (!clean) return '';
    if (/[\s/?#\\]/.test(clean) || clean.length < 10) {
        throw makeError(
            400,
            'INVALID_BOT_TOKEN',
            'Telegram Bot Token 格式无效',
        );
    }
    return clean;
}

function normalizeStoredConfig(raw) {
    const base = getDefaultNotifyConfig();
    if (!raw || typeof raw !== 'object') return base;
    return {
        version: 1,
        enabled: Boolean(raw.enabled),
        botToken: typeof raw.botToken === 'string' ? raw.botToken : '',
        chatId: typeof raw.chatId === 'string' ? raw.chatId : '',
        apiBaseUrl: normalizeApiBaseUrl(raw.apiBaseUrl, {
            allowPrivateHosts: true,
        }),
        proxy: typeof raw.proxy === 'string' ? raw.proxy.trim() : '',
        trafficThresholdPct: clampInt(
            raw.trafficThresholdPct,
            0,
            100,
            base.trafficThresholdPct,
        ),
        expireWarningDays: clampInt(
            raw.expireWarningDays,
            0,
            365,
            base.expireWarningDays,
        ),
        alertOnFetchError: Boolean(raw.alertOnFetchError),
        checkIntervalMinutes: clampInt(
            raw.checkIntervalMinutes,
            15,
            1440,
            base.checkIntervalMinutes,
        ),
        cooldownHours: clampInt(raw.cooldownHours, 1, 168, base.cooldownHours),
        lastCheckAt:
            typeof raw.lastCheckAt === 'number' &&
            Number.isFinite(raw.lastCheckAt)
                ? raw.lastCheckAt
                : null,
        lastSummary:
            raw.lastSummary && typeof raw.lastSummary === 'object'
                ? raw.lastSummary
                : null,
        alertHistory:
            raw.alertHistory &&
            typeof raw.alertHistory === 'object' &&
            !Array.isArray(raw.alertHistory)
                ? { ...raw.alertHistory }
                : {},
    };
}

export function maskBotToken(token) {
    const str = String(token || '');
    if (!str) return '';
    if (str.length <= 10) return '***';
    return `${str.slice(0, 6)}...${str.slice(-4)}`;
}

export function sanitizeNotifyConfig(cfg) {
    const norm = normalizeStoredConfig(cfg);
    return {
        enabled: norm.enabled,
        hasBotToken: Boolean(norm.botToken),
        botTokenMasked: maskBotToken(norm.botToken),
        chatId: norm.chatId,
        apiBaseUrl: norm.apiBaseUrl,
        proxy: norm.proxy,
        trafficThresholdPct: norm.trafficThresholdPct,
        expireWarningDays: norm.expireWarningDays,
        alertOnFetchError: norm.alertOnFetchError,
        checkIntervalMinutes: norm.checkIntervalMinutes,
        cooldownHours: norm.cooldownHours,
        lastCheckAt: norm.lastCheckAt,
        lastSummary: norm.lastSummary,
    };
}

export function loadNotifyConfig(userId) {
    const filePath = getNotifyFilePath(userId);
    const fs = getFs();
    if (!fs || !fs.existsSync(filePath)) {
        return getDefaultNotifyConfig();
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        return normalizeStoredConfig(parsed);
    } catch {
        return getDefaultNotifyConfig();
    }
}

export function saveNotifyConfig(userId, cfg) {
    const filePath = getNotifyFilePath(userId);
    const normalized = normalizeStoredConfig(cfg);
    writeFileAtomic(filePath, JSON.stringify(normalized, null, 2), {
        mode: 0o600,
    });
    return normalized;
}

export function getSanitizedNotifyConfig(userId) {
    return sanitizeNotifyConfig(loadNotifyConfig(userId));
}

export function updateNotifyConfig(
    userId,
    patch = {},
    { allowPrivateHosts = false } = {},
) {
    const current = loadNotifyConfig(userId);
    const next = { ...current };

    if (typeof patch.enabled === 'boolean') {
        next.enabled = patch.enabled;
    }
    if (patch.clearBotToken === true) {
        next.botToken = '';
    } else if (
        typeof patch.botToken === 'string' &&
        patch.botToken.trim() !== ''
    ) {
        next.botToken = validateBotToken(patch.botToken);
    }
    if (patch.chatId !== undefined) {
        next.chatId = String(patch.chatId || '').trim();
    }
    if (patch.apiBaseUrl !== undefined) {
        next.apiBaseUrl = normalizeApiBaseUrl(patch.apiBaseUrl, {
            strict: true,
            allowPrivateHosts,
        });
    }
    if (patch.proxy !== undefined) {
        next.proxy = normalizeNotifyProxy(patch.proxy, {
            strict: true,
            allowPrivateHosts,
        });
    }
    if (patch.trafficThresholdPct !== undefined) {
        const val = Number(patch.trafficThresholdPct);
        if (!Number.isFinite(val) || val < 0 || val > 100) {
            throw makeError(
                400,
                'INVALID_THRESHOLD',
                '流量预警阈值需在 0 到 100 之间',
            );
        }
        next.trafficThresholdPct = Math.round(val);
    }
    if (patch.expireWarningDays !== undefined) {
        const val = Number(patch.expireWarningDays);
        if (!Number.isFinite(val) || val < 0 || val > 365) {
            throw makeError(
                400,
                'INVALID_EXPIRE_DAYS',
                '到期提前提醒天数需在 0 到 365 之间',
            );
        }
        next.expireWarningDays = Math.round(val);
    }
    if (typeof patch.alertOnFetchError === 'boolean') {
        next.alertOnFetchError = patch.alertOnFetchError;
    }
    if (patch.checkIntervalMinutes !== undefined) {
        const val = Number(patch.checkIntervalMinutes);
        if (!Number.isFinite(val) || val < 15 || val > 1440) {
            throw makeError(
                400,
                'INVALID_INTERVAL',
                '巡检周期需在 15 到 1440 分钟之间',
            );
        }
        next.checkIntervalMinutes = Math.round(val);
    }
    if (patch.cooldownHours !== undefined) {
        const val = Number(patch.cooldownHours);
        if (!Number.isFinite(val) || val < 1 || val > 168) {
            throw makeError(
                400,
                'INVALID_COOLDOWN',
                '同类告警冷却时间需在 1 到 168 小时之间',
            );
        }
        next.cooldownHours = Math.round(val);
    }

    const saved = saveNotifyConfig(userId, next);
    return sanitizeNotifyConfig(saved);
}

export async function sendTelegramMessage({
    botToken,
    chatId,
    apiBaseUrl = DEFAULT_API_BASE,
    proxy = '',
    text,
    allowPrivateHosts = false,
} = {}) {
    const cleanToken = validateBotToken(botToken);
    const cleanChatId = String(chatId || '').trim();
    const cleanBase = normalizeApiBaseUrl(apiBaseUrl, {
        strict: true,
        allowPrivateHosts,
    });
    const cleanProxy = normalizeNotifyProxy(proxy, {
        strict: true,
        allowPrivateHosts,
    });

    if (!cleanToken || !cleanChatId) {
        throw makeError(
            400,
            'MISSING_TELEGRAM_CONFIG',
            '请先填写 Telegram Bot Token 和 Chat ID',
        );
    }

    await assertResolvedHostPublic(new URL(cleanBase).hostname, {
        allowPrivateHosts,
        code: 'INVALID_API_BASE_URL',
        label: 'Telegram API 地址',
    });
    if (cleanProxy) {
        await assertResolvedHostPublic(new URL(cleanProxy).hostname, {
            allowPrivateHosts,
            code: 'INVALID_NOTIFY_PROXY',
            label: '通知代理地址',
        });
    }

    const url = `${cleanBase}/bot${cleanToken}/sendMessage`;
    const http = HTTP();
    let resp;
    try {
        resp = await http.post({
            url,
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                chat_id: cleanChatId,
                text: String(text || ''),
                disable_web_page_preview: true,
            }),
            proxy: cleanProxy || undefined,
            timeout: 15000,
        });
    } catch (err) {
        throw makeError(
            502,
            'TELEGRAM_NETWORK_ERROR',
            `Telegram 推送连接失败: ${err?.message ?? err}`,
        );
    }

    let parsed = null;
    try {
        parsed = JSON.parse(resp?.body || '{}');
    } catch {
        // non-JSON response
    }

    if (!resp || resp.statusCode >= 400 || (parsed && parsed.ok === false)) {
        const desc =
            parsed?.description ||
            `HTTP ${resp?.statusCode || 'unknown'}`;
        throw makeError(
            502,
            'TELEGRAM_API_ERROR',
            `Telegram 推送失败: ${desc}`,
        );
    }

    return parsed || { ok: true };
}

function formatBytesHuman(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num < 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let val = num;
    let idx = 0;
    while (val >= 1024 && idx < units.length - 1) {
        val /= 1024;
        idx++;
    }
    return `${idx === 0 ? val.toFixed(0) : val.toFixed(2)} ${units[idx]}`;
}

function formatExpireDate(expireMs) {
    try {
        return new Date(expireMs).toISOString().slice(0, 10);
    } catch {
        return String(expireMs);
    }
}

function parseUrlWithHashArgs(rawUrl) {
    const firstLine =
        `${rawUrl || ''}`
            .split(/[\r\n]+/)
            .map((line) => line.trim())
            .find((line) => line.length > 0) || '';
    const parts = firstLine.split('#');
    const url = parts[0] || '';
    let args = {};
    if (parts.length > 1) {
        try {
            args = JSON.parse(decodeURIComponent(parts[1]));
        } catch {
            for (const pair of parts[1].split('&')) {
                const eqIdx = pair.indexOf('=');
                if (eqIdx === -1) {
                    if (pair) args[pair] = true;
                    continue;
                }
                const k = pair.slice(0, eqIdx);
                const v = pair.slice(eqIdx + 1);
                args[k] = v === '' ? true : decodeURIComponent(v);
            }
        }
    }
    return { url, args };
}

function appendFlowArgs(url, { insecure = false, bypassCache = false } = {}) {
    if (!url) return url;
    const base = String(url).split('#')[0];
    const hashOpts = {};
    if (insecure) hashOpts.insecure = true;
    if (bypassCache) hashOpts.noCache = true;
    if (Object.keys(hashOpts).length === 0) return base;
    return `${base}#${encodeURIComponent(JSON.stringify(hashOpts))}`;
}

async function resolveSubscriptionFlow(sub, { bypassCache = false } = {}) {
    if (!sub || !sub.name || sub.noFlow) {
        return { skipped: true };
    }

    if (
        sub.source === 'local' &&
        !['localFirst', 'remoteFirst'].includes(sub.mergeSources)
    ) {
        if (!sub.subUserinfo) {
            return { skipped: true };
        }
        let headerStr = sub.subUserinfo;
        if (/^https?:\/\//i.test(sub.subUserinfo)) {
            try {
                headerStr = await getFlowHeaders(
                    undefined,
                    undefined,
                    undefined,
                    sub.proxy,
                    appendFlowArgs(sub.subUserinfo, { bypassCache }),
                );
            } catch (err) {
                return {
                    error: String(err?.message ?? err),
                };
            }
        }
        if (!headerStr) {
            return { noFlowHeader: true };
        }
        try {
            const parsed = parseFlowHeaders(headerStr);
            return parsed ? { flow: parsed } : { noFlowHeader: true };
        } catch (err) {
            return { error: `流量信息解析失败: ${err?.message ?? err}` };
        }
    }

    const { url, args } = parseUrlWithHashArgs(sub.url);
    if (args.noFlow || !/^https?:\/\//i.test(url)) {
        return { skipped: true };
    }

    let remoteFlowHeaders = '';
    try {
        remoteFlowHeaders = await getFlowHeaders(
            appendFlowArgs(url, {
                insecure: Boolean(args.insecure),
                bypassCache,
            }),
            args.flowUserAgent,
            undefined,
            sub.proxy,
            args.flowUrl
                ? appendFlowArgs(args.flowUrl, { bypassCache })
                : undefined,
            args.flowHeaders,
        );
    } catch (err) {
        return {
            error: String(err?.message ?? err),
        };
    }

    let customFlowHeaders = '';
    if (/^https?:\/\//i.test(sub.subUserinfo || '')) {
        try {
            customFlowHeaders = await getFlowHeaders(
                undefined,
                undefined,
                undefined,
                sub.proxy,
                appendFlowArgs(sub.subUserinfo, { bypassCache }),
            );
        } catch {
            // ignore optional subUserinfo link failure
        }
    } else if (sub.subUserinfo) {
        customFlowHeaders = sub.subUserinfo;
    }

    const combined = [customFlowHeaders, remoteFlowHeaders]
        .filter(Boolean)
        .join('; ');
    if (!combined) {
        return { noFlowHeader: true };
    }

    try {
        const flow = parseFlowHeaders(combined);
        if (!flow) return { noFlowHeader: true };
        const remainingDays = getRmainingDays({
            resetDay: args.resetDay,
            startDate: args.startDate,
            cycleDays: args.cycleDays,
        });
        if (remainingDays != null) {
            flow.remainingDays = remainingDays;
        }
        return { flow };
    } catch (err) {
        return { error: `流量信息解析失败: ${err?.message ?? err}` };
    }
}

export async function runUserSubscriptionAlertCheck(
    userId,
    { force = false, bypassCache = false, sendNotifications = true } = {},
) {
    if (runningUsers.has(userId)) {
        return {
            skipped: true,
            reason: 'CHECK_ALREADY_RUNNING',
        };
    }

    runningUsers.add(userId);
    try {
        return await runWithUserContext(userId, async () => {
            const now = Date.now();
            const cfg = loadNotifyConfig(userId);
            const rawSubs = $.read(SUBS_KEY);
            const allSubs = Array.isArray(rawSubs) ? rawSubs : [];
            const cooldownMs = cfg.cooldownHours * 3600 * 1000;

            const evaluations = await Promise.all(
                allSubs.map(async (sub) => {
                    if (!sub || !sub.name) return null;
                    const displayName = sub.displayName || sub.name;
                    const flowRes = await resolveSubscriptionFlow(sub, {
                        bypassCache,
                    });
                    const triggers = [];

                    const trafficKey = `${sub.name}::traffic`;
                    const expireKey = `${sub.name}::expire`;
                    const errorKey = `${sub.name}::fetch_error`;

                    if (flowRes.error) {
                        if (cfg.alertOnFetchError) {
                            triggers.push({
                                key: errorKey,
                                type: 'fetch_error',
                                subName: sub.name,
                                displayName,
                                message: `❌ 订阅状态拉取失败：${flowRes.error}`,
                            });
                        } else {
                            delete cfg.alertHistory[errorKey];
                        }
                    } else {
                        delete cfg.alertHistory[errorKey];
                    }

                    if (flowRes.flow) {
                        const { total, usage, expires } = flowRes.flow;
                        const used =
                            Number(usage?.upload || 0) +
                            Number(usage?.download || 0);
                        const totalNum = Number(total || 0);

                        if (cfg.trafficThresholdPct > 0 && totalNum > 0) {
                            const usedPct = (used / totalNum) * 100;
                            if (usedPct >= cfg.trafficThresholdPct) {
                                const msg =
                                    usedPct >= 100
                                        ? `🚫 流量已耗尽：${usedPct.toFixed(
                                              1,
                                          )}%（${formatBytesHuman(
                                              used,
                                          )} / ${formatBytesHuman(totalNum)}）`
                                        : `⚠️ 流量已使用 ${usedPct.toFixed(
                                              1,
                                          )}%（${formatBytesHuman(
                                              used,
                                          )} / ${formatBytesHuman(totalNum)}）`;
                                triggers.push({
                                    key: trafficKey,
                                    type: 'traffic',
                                    subName: sub.name,
                                    displayName,
                                    message: msg,
                                });
                            } else {
                                delete cfg.alertHistory[trafficKey];
                            }
                        } else {
                            delete cfg.alertHistory[trafficKey];
                        }

                        if (
                            cfg.expireWarningDays > 0 &&
                            expires !== undefined &&
                            expires !== null &&
                            Number.isFinite(Number(expires)) &&
                            Number(expires) > 0
                        ) {
                            const rawExp = Number(expires);
                            const expireMs =
                                rawExp < 1e12 ? rawExp * 1000 : rawExp;
                            const daysLeft = (expireMs - now) / 86400000;
                            const dateStr = formatExpireDate(expireMs);

                            if (daysLeft <= cfg.expireWarningDays) {
                                const msg =
                                    daysLeft <= 0
                                        ? `🚫 订阅已过期（到期日：${dateStr}）`
                                        : `⏳ 距离到期仅剩 ${Math.max(
                                              1,
                                              Math.ceil(daysLeft),
                                          )} 天（到期日：${dateStr}）`;
                                triggers.push({
                                    key: expireKey,
                                    type: 'expire',
                                    subName: sub.name,
                                    displayName,
                                    message: msg,
                                });
                            } else {
                                delete cfg.alertHistory[expireKey];
                            }
                        } else {
                            delete cfg.alertHistory[expireKey];
                        }
                    }

                    return {
                        subName: sub.name,
                        displayName,
                        triggers,
                    };
                }),
            );

            const activeTriggers = [];
            for (const item of evaluations) {
                if (!item) continue;
                for (const trig of item.triggers) {
                    activeTriggers.push(trig);
                }
            }

            const toSend = [];
            let skippedCooldown = 0;
            for (const trig of activeTriggers) {
                const prev = cfg.alertHistory[trig.key];
                const lastSentAt =
                    prev && typeof prev.sentAt === 'number' ? prev.sentAt : 0;
                if (!force && lastSentAt && now - lastSentAt < cooldownMs) {
                    skippedCooldown++;
                } else {
                    toSend.push(trig);
                }
            }

            let alertsSent = 0;
            let sendError = null;
            if (
                sendNotifications &&
                toSend.length > 0 &&
                cfg.botToken &&
                cfg.chatId
            ) {
                const grouped = new Map();
                for (const item of toSend) {
                    if (!grouped.has(item.subName)) {
                        grouped.set(item.subName, {
                            displayName: item.displayName,
                            lines: [],
                        });
                    }
                    grouped.get(item.subName).lines.push(item.message);
                }

                const sections = [];
                for (const [, entry] of grouped) {
                    sections.push(
                        `• ${entry.displayName}\n  ${entry.lines.join('\n  ')}`,
                    );
                }

                const text = [
                    '🔔 Sub-Store 订阅预警通知',
                    '',
                    ...sections,
                ].join('\n');

                try {
                    const userRecord = getUserById(userId);
                    await sendTelegramMessage({
                        botToken: cfg.botToken,
                        chatId: cfg.chatId,
                        apiBaseUrl: cfg.apiBaseUrl,
                        proxy: cfg.proxy,
                        allowPrivateHosts: userRecord?.role === 'admin',
                        text,
                    });
                    for (const item of toSend) {
                        cfg.alertHistory[item.key] = { sentAt: now };
                    }
                    alertsSent = toSend.length;
                } catch (err) {
                    sendError = err?.message ?? String(err);
                }
            }

            const checkedSubs = evaluations.filter(Boolean).length;
            cfg.lastCheckAt = now;
            cfg.lastSummary = {
                checkedSubs,
                alertsFound: activeTriggers.length,
                alertsSent,
                skippedCooldown,
                error: sendError,
            };
            saveNotifyConfig(userId, cfg);

            return {
                checkedAt: now,
                checkedSubs,
                alertsFound: activeTriggers.length,
                alertsSent,
                skippedCooldown,
                sendError,
                alerts: activeTriggers.map((t) => ({
                    subName: t.subName,
                    displayName: t.displayName,
                    type: t.type,
                    message: t.message,
                })),
            };
        });
    } finally {
        runningUsers.delete(userId);
    }
}

export function startTelegramAlertScheduler({ listActiveUsers }) {
    if (schedulerStarted || typeof listActiveUsers !== 'function') return;
    schedulerStarted = true;

    let tickMs = 5 * 60 * 1000;
    try {
        const raw = Number(eval('process.env.SUB_STORE_NOTIFY_TICK_MS'));
        if (Number.isFinite(raw) && raw >= 5000) {
            tickMs = Math.floor(raw);
        }
    } catch {
        // ignore
    }

    const timer = setInterval(async () => {
        try {
            const users = listActiveUsers() || [];
            const now = Date.now();
            for (const user of users) {
                if (!user?.id || user.disabled) continue;
                try {
                    const cfg = loadNotifyConfig(user.id);
                    if (!cfg.enabled || !cfg.botToken || !cfg.chatId) continue;
                    const intervalMs = cfg.checkIntervalMinutes * 60 * 1000;
                    if (cfg.lastCheckAt && now - cfg.lastCheckAt < intervalMs) {
                        continue;
                    }
                    await runUserSubscriptionAlertCheck(user.id, {
                        force: false,
                        bypassCache: true,
                        sendNotifications: true,
                    });
                } catch (err) {
                    $.error(
                        `[TG Notify] 用户 ${user.username || user.id} 定时巡检失败: ${
                            err?.message ?? err
                        }`,
                    );
                }
            }
        } catch (err) {
            $.error(`[TG Notify] 巡检调度异常: ${err?.message ?? err}`);
        }
    }, tickMs);

    if (typeof timer.unref === 'function') {
        timer.unref();
    }
}
