import getCrypto from '@/runtime/crypto';
import getFs from '@/runtime/fs';
import getPath from '@/runtime/path';
import { getDataBasePath, writeFileAtomic } from '@/utils/user-store';
import {
    DEFAULT_API_KEY_READ_RATE_LIMIT_PER_HOUR,
    DEFAULT_API_KEY_WRITE_RATE_LIMIT_PER_HOUR,
    extractApiKeyFromRequest,
    getClientIp,
    isIpAllowedByList,
    recordApiKeyUsage,
    verifyApiKeyTokenDetailed,
} from '@/utils/auth';

const MAX_AUDIT_ENTRIES_PER_USER = 200;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const apiKeyRateBuckets = new Map();

function getAuditFilePath(userId) {
    const path = getPath();
    return path.join(
        getDataBasePath(),
        'users',
        userId,
        'api-key-audit.json',
    );
}

function loadAuditLogs(userId) {
    const fs = getFs();
    const filePath = getAuditFilePath(userId);
    if (!fs || !fs.existsSync(filePath)) {
        return [];
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

export function appendApiKeyAuditLog(userId, entry = {}) {
    if (!userId) return null;
    const crypto = getCrypto();
    const statusCode = Number(entry.statusCode) || 0;
    const record = {
        id: `aud_${crypto.randomBytes(8).toString('hex')}`,
        timestamp: Number(entry.timestamp) || Date.now(),
        keyId: String(entry.keyId || ''),
        keyName: String(entry.keyName || ''),
        keyPrefix: String(entry.keyPrefix || ''),
        method: String(entry.method || '').toUpperCase(),
        path: String(entry.path || ''),
        targetType: String(entry.targetType || ''),
        targetId: String(entry.targetId || ''),
        statusCode,
        outcome: statusCode >= 200 && statusCode < 400 ? 'ok' : 'failed',
        errorCode: entry.errorCode ? String(entry.errorCode) : null,
        ip: String(entry.ip || ''),
        contentBeforeHash: entry.contentBeforeHash
            ? String(entry.contentBeforeHash)
            : null,
        contentAfterHash: entry.contentAfterHash
            ? String(entry.contentAfterHash)
            : null,
        nodeCountBefore:
            typeof entry.nodeCountBefore === 'number' &&
            Number.isFinite(entry.nodeCountBefore)
                ? entry.nodeCountBefore
                : null,
        nodeCountAfter:
            typeof entry.nodeCountAfter === 'number' &&
            Number.isFinite(entry.nodeCountAfter)
                ? entry.nodeCountAfter
                : null,
    };

    try {
        const list = loadAuditLogs(userId);
        const next = [record, ...list].slice(0, MAX_AUDIT_ENTRIES_PER_USER);
        writeFileAtomic(
            getAuditFilePath(userId),
            JSON.stringify(next, null, 2),
            { mode: 0o600 },
        );
    } catch {
        // Audit log write failure must never break the API response
    }
    return record;
}

export function listApiKeyAuditLogs(userId, { keyId = '', limit = 30 } = {}) {
    if (!userId) return [];
    const filterKeyId = String(keyId || '').trim();
    const numLimit = Number(limit);
    const clampedLimit = Number.isFinite(numLimit)
        ? Math.min(Math.max(Math.floor(numLimit), 1), MAX_AUDIT_ENTRIES_PER_USER)
        : 30;
    const all = loadAuditLogs(userId);
    const filtered = filterKeyId
        ? all.filter((item) => item && item.keyId === filterKeyId)
        : all;
    return filtered.slice(0, clampedLimit);
}

export function checkApiKeyRateLimit(
    keyId,
    scope = 'write',
    limitPerHour = null,
) {
    const normalizedScope = scope === 'read' ? 'read' : 'write';
    const defaultLimit =
        normalizedScope === 'read'
            ? DEFAULT_API_KEY_READ_RATE_LIMIT_PER_HOUR
            : DEFAULT_API_KEY_WRITE_RATE_LIMIT_PER_HOUR;
    const limit =
        Number.isInteger(Number(limitPerHour)) && Number(limitPerHour) > 0
            ? Number(limitPerHour)
            : defaultLimit;
    const bucketKey = `${keyId}:${normalizedScope}`;
    const now = Date.now();
    const cutoff = now - RATE_WINDOW_MS;
    const prev = apiKeyRateBuckets.get(bucketKey) || [];
    const recent = prev.filter((ts) => ts > cutoff);

    if (recent.length >= limit) {
        const oldest = recent[0];
        const resetAtMs = oldest + RATE_WINDOW_MS;
        const retryAfterSec = Math.max(1, Math.ceil((resetAtMs - now) / 1000));
        apiKeyRateBuckets.set(bucketKey, recent);
        return {
            allowed: false,
            scope: normalizedScope,
            limit,
            remaining: 0,
            resetAtSec: Math.ceil(resetAtMs / 1000),
            retryAfterSec,
        };
    }

    recent.push(now);
    apiKeyRateBuckets.set(bucketKey, recent);
    const oldest = recent[0];
    const resetAtMs = oldest + RATE_WINDOW_MS;
    return {
        allowed: true,
        scope: normalizedScope,
        limit,
        remaining: Math.max(0, limit - recent.length),
        resetAtSec: Math.ceil(resetAtMs / 1000),
        retryAfterSec: 0,
    };
}

export function resetApiKeyRateLimits() {
    apiKeyRateBuckets.clear();
}

export function attachApiKeyAudit(
    req,
    res,
    { userId, apiKey, ip, targetType = 'other', targetId = '' } = {},
) {
    if (!req || !res || !userId || !apiKey) return null;
    if (req._subStoreApiAudit) {
        if (targetType && req._subStoreApiAudit.targetType === 'other') {
            req._subStoreApiAudit.targetType = targetType;
        }
        if (targetId && !req._subStoreApiAudit.targetId) {
            req._subStoreApiAudit.targetId = targetId;
        }
        return req._subStoreApiAudit;
    }

    const audit = {
        userId,
        keyId: apiKey.id,
        keyName: apiKey.name,
        keyPrefix: apiKey.keyPrefix,
        method: String(req.method || 'GET').toUpperCase(),
        path: String(req.path || req.url || '').split('?')[0],
        targetType: String(targetType || 'other'),
        targetId: String(targetId || ''),
        ip: String(ip || ''),
        errorCode: null,
        contentBeforeHash: null,
        contentAfterHash: null,
        nodeCountBefore: null,
        nodeCountAfter: null,
    };
    req._subStoreApiAudit = audit;

    res.once('finish', () => {
        appendApiKeyAuditLog(audit.userId, {
            keyId: audit.keyId,
            keyName: audit.keyName,
            keyPrefix: audit.keyPrefix,
            method: audit.method,
            path: audit.path,
            targetType: audit.targetType,
            targetId: audit.targetId,
            statusCode: res.statusCode,
            errorCode: audit.errorCode,
            ip: audit.ip,
            contentBeforeHash: audit.contentBeforeHash,
            contentAfterHash: audit.contentAfterHash,
            nodeCountBefore: audit.nodeCountBefore,
            nodeCountAfter: audit.nodeCountAfter,
        });
    });

    return audit;
}

export function sendApiKeyJsonError(res, status, code, message) {
    res.status(status).json({
        status: 'failed',
        error: {
            code,
            message,
        },
    });
}

export function enforceApiKeyGuard(
    req,
    res,
    {
        checkRateLimit = true,
        rateLimitScope = '',
        recordUsage = true,
        targetType = 'other',
        targetId = '',
    } = {},
) {
    const apiKeyHeader = extractApiKeyFromRequest(req);
    if (!apiKeyHeader.presented) {
        return { isApiKey: false, ok: false };
    }

    const ip = getClientIp(req);
    const verified = verifyApiKeyTokenDetailed(apiKeyHeader.token, {
        recordUsage: false,
    });
    if (!verified.ok) {
        if (verified.user && verified.apiKey) {
            const audit = attachApiKeyAudit(req, res, {
                userId: verified.user.id,
                apiKey: verified.apiKey,
                ip,
                targetType,
                targetId,
            });
            if (audit) {
                audit.errorCode = `API_KEY_${String(verified.reason || 'invalid').toUpperCase()}`;
            }
        }
        sendApiKeyJsonError(
            res,
            401,
            'INVALID_API_KEY',
            'API 密钥无效、已停用或已过期',
        );
        return { isApiKey: true, ok: false };
    }

    const { user, apiKey } = verified;
    const audit = attachApiKeyAudit(req, res, {
        userId: user.id,
        apiKey,
        ip,
        targetType,
        targetId,
    });

    if (
        Array.isArray(apiKey.allowedIps) &&
        apiKey.allowedIps.length > 0 &&
        !isIpAllowedByList(ip, apiKey.allowedIps)
    ) {
        if (audit) audit.errorCode = 'API_KEY_IP_FORBIDDEN';
        sendApiKeyJsonError(
            res,
            403,
            'API_KEY_IP_FORBIDDEN',
            `来源 IP (${ip}) 不在该 API 密钥的白名单中`,
        );
        return { isApiKey: true, ok: false };
    }

    if (checkRateLimit) {
        const method = String(req.method || 'GET').toUpperCase();
        const scope =
            rateLimitScope === 'read' || rateLimitScope === 'write'
                ? rateLimitScope
                : ['GET', 'HEAD', 'OPTIONS'].includes(method)
                  ? 'read'
                  : 'write';
        const limitForScope =
            scope === 'read'
                ? apiKey.readRateLimitPerHour
                : (apiKey.writeRateLimitPerHour ?? apiKey.rateLimitPerHour);
        const rate = checkApiKeyRateLimit(apiKey.id, scope, limitForScope);
        res.set('X-RateLimit-Scope', rate.scope);
        res.set('X-RateLimit-Limit', String(rate.limit));
        res.set('X-RateLimit-Remaining', String(rate.remaining));
        res.set('X-RateLimit-Reset', String(rate.resetAtSec));
        if (!rate.allowed) {
            res.set('Retry-After', String(rate.retryAfterSec));
            if (audit) audit.errorCode = 'API_KEY_RATE_LIMITED';
            const scopeLabel = rate.scope === 'read' ? '读接口' : '写接口';
            sendApiKeyJsonError(
                res,
                429,
                'API_KEY_RATE_LIMITED',
                `API 密钥${scopeLabel}调用频率超过上限（${rate.limit} 次/小时），请在 ${rate.retryAfterSec} 秒后重试`,
            );
            return { isApiKey: true, ok: false };
        }
    }

    if (recordUsage) {
        recordApiKeyUsage(apiKey.id);
    }

    return { isApiKey: true, ok: true, user, apiKey };
}
