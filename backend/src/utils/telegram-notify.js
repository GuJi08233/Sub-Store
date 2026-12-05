import $ from '@/core/app';
import { HTTP } from '@/vendor/open-api';
import { SUBS_KEY } from '@/constants';
import getFs from '@/runtime/fs';
import getPath from '@/runtime/path';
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

const USER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_API_BASE = 'https://api.telegram.org';
const runningUsers = new Set();
let schedulerStarted = false;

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

function normalizeApiBaseUrl(raw, { strict = false } = {}) {
    const trimmed = String(raw || '').trim().replace(/\/+$/, '');
    if (!trimmed) return DEFAULT_API_BASE;
    if (!/^https?:\/\//i.test(trimmed)) {
        if (strict) {
            throw makeError(
                400,
                'INVALID_API_BASE_URL',
                'Telegram API 地址必须以 http:// 或 https:// 开头',
            );
        }
        return DEFAULT_API_BASE;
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
        apiBaseUrl: normalizeApiBaseUrl(raw.apiBaseUrl),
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
    writeFileAtomic(filePath, JSON.stringify(normalized, null, 2));
    return normalized;
}

export function getSanitizedNotifyConfig(userId) {
    return sanitizeNotifyConfig(loadNotifyConfig(userId));
}

export function updateNotifyConfig(userId, patch = {}) {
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
        });
    }
    if (patch.proxy !== undefined) {
        next.proxy = String(patch.proxy || '').trim();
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
} = {}) {
    const cleanToken = validateBotToken(botToken);
    const cleanChatId = String(chatId || '').trim();
    const cleanBase = normalizeApiBaseUrl(apiBaseUrl, { strict: true });

    if (!cleanToken || !cleanChatId) {
        throw makeError(
            400,
            'MISSING_TELEGRAM_CONFIG',
            '请先填写 Telegram Bot Token 和 Chat ID',
        );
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
            proxy: proxy ? String(proxy).trim() : undefined,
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
                    await sendTelegramMessage({
                        botToken: cfg.botToken,
                        chatId: cfg.chatId,
                        apiBaseUrl: cfg.apiBaseUrl,
                        proxy: cfg.proxy,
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
