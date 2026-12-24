import getCrypto from '@/runtime/crypto';
import getFs from '@/runtime/fs';
import getPath from '@/runtime/path';
import {
    deleteUserStorage,
    getDataBasePath,
    getOrCreateUserContext,
    getUserDataStats,
    runWithUserContext,
    seedUserStoreFromLegacyIfPresent,
    writeFileAtomic,
} from '@/utils/user-store';
import { stopUserArtifactCronJobs } from '@/utils/artifact-cron';
import { findShareToken } from '@/restful/token';
import { validateSafeRegexPattern } from '@/utils/safe-regex';
import {
    isLegacyNodeKey,
    renameNodeKey,
    resolveLegacyNodeKey,
} from '@/utils/node-keys';

export const SESSION_COOKIE_NAME = 'sub_store_session';
export const API_KEY_PREFIX = 'ssak_';
export const VALID_API_KEY_SCOPE_MODES = ['none', 'selected', 'all'];
export const VALID_API_KEY_ACTIONS = ['read', 'write', 'create', 'delete'];
export const MAX_API_KEYS_PER_USER = 50;
export const VALID_API_KEY_SUB_EXTRA_FIELDS = [
    'displayName',
    'nodePrefix',
    'excludeFilter',
];
export const DEFAULT_API_KEY_WRITE_RATE_LIMIT_PER_HOUR = 60;
export const DEFAULT_API_KEY_READ_RATE_LIMIT_PER_HOUR = 600;
export const MAX_API_KEY_WRITE_RATE_LIMIT_PER_HOUR = 10000;
export const MAX_API_KEY_READ_RATE_LIMIT_PER_HOUR = 100000;
export const DEFAULT_API_KEY_RATE_LIMIT_PER_HOUR =
    DEFAULT_API_KEY_WRITE_RATE_LIMIT_PER_HOUR;
export const MAX_API_KEY_RATE_LIMIT_PER_HOUR =
    MAX_API_KEY_WRITE_RATE_LIMIT_PER_HOUR;
export const MAX_API_KEY_ALLOWED_IPS = 50;
export const VALID_LINK_SOURCE_TYPES = ['all', 'sub', 'col', 'file'];
export const VALID_SELECTION_MODES = ['all', 'selected', 'subs'];
export const FORBIDDEN_PUBLIC_QUERY_KEYS = new Set([
    'url',
    'content',
    'fakesub',
    'fakefile',
    '_fakenode',
    'mergesources',
    'subinfourl',
    'subinfouseragent',
    'ua',
    'proxy',
    'type',
    'source',
    'sourcetype',
    'sourcename',
    'mode',
    '$options',
]);
export const ALLOWED_PUBLIC_QUERY_KEYS = new Set([
    'target',
    'platform',
    'noFlow',
    'noCache',
    'includeUnsupportedProxy',
    'prettyYaml',
    'pretty-yaml',
    'produceType',
    'download',
    'ignoreFailedRemoteSub',
    'mihomoExternal',
    'mihomoMerge',
    'mihomoMergeName',
    'mihomoLocalPort',
]);

const USERNAME_RE = /^[a-zA-Z0-9._-]{2,32}$/;
const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const MAX_LOGIN_RATE_ENTRIES = 10000;
const DUMMY_PASSWORD_SALT = '00000000000000000000000000000000';

export function hasForbiddenPublicQueryOverride(query) {
    if (!query || typeof query !== 'object') return false;
    for (const key of Object.keys(query)) {
        if (FORBIDDEN_PUBLIC_QUERY_KEYS.has(String(key).toLowerCase())) {
            return true;
        }
    }
    return false;
}

export function filterAllowedPublicQuery(query) {
    const filtered = {};
    if (!query || typeof query !== 'object') return filtered;
    for (const key of Object.keys(query)) {
        if (ALLOWED_PUBLIC_QUERY_KEYS.has(key)) {
            filtered[key] = query[key];
        }
    }
    return filtered;
}

let cachedAuthStore = null;
const loginFailures = new Map();

export function isAuthEnabled() {
    try {
        const val = eval('process.env.SUB_STORE_AUTH_ENABLED');
        return ['true', '1', 'yes', 'on'].includes(
            String(val || '')
                .trim()
                .toLowerCase(),
        );
    } catch {
        return false;
    }
}

function getSessionTtlMs() {
    try {
        const raw = eval('process.env.SUB_STORE_AUTH_SESSION_TTL_MS');
        const num = Number(raw);
        if (Number.isFinite(num) && num >= 60 * 1000) {
            return Math.floor(num);
        }
    } catch {
        // ignore
    }
    return DEFAULT_SESSION_TTL_MS;
}

function getAuthFilePath() {
    const path = getPath();
    return path
        ? path.join(getDataBasePath(), 'auth.json')
        : `${getDataBasePath()}/auth.json`;
}

function createRandomToken(bytes = 18) {
    const crypto = getCrypto();
    return crypto.randomBytes(bytes).toString('base64url');
}

function createRandomId(prefix) {
    const crypto = getCrypto();
    return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function createDefaultAuthData() {
    const crypto = getCrypto();
    return {
        version: 1,
        sessionSecret: crypto.randomBytes(32).toString('hex'),
        users: [],
        customLinks: [],
        apiKeys: [],
    };
}

function normalizeAuthData(raw) {
    const base = createDefaultAuthData();
    if (!raw || typeof raw !== 'object') return base;
    return {
        version: 1,
        sessionSecret:
            typeof raw.sessionSecret === 'string' &&
            raw.sessionSecret.length >= 32
                ? raw.sessionSecret
                : base.sessionSecret,
        users: Array.isArray(raw.users) ? raw.users : [],
        customLinks: Array.isArray(raw.customLinks)
            ? raw.customLinks.map((link) => ({
                  ...link,
                  selectionMode: normalizeSelectionMode(link?.selectionMode),
                  selectedSubs: normalizeNodeKeyList(link?.selectedSubs),
                  selectedNodes: normalizeNodeKeyList(link?.selectedNodes),
                  excludedNodes: normalizeNodeKeyList(link?.excludedNodes),
                  excludeFilter: normalizeExcludeFilter(link?.excludeFilter),
              }))
            : [],
        apiKeys: Array.isArray(raw.apiKeys)
            ? raw.apiKeys.map((item) => {
                  const writeRateLimitPerHour = normalizeApiKeyRateLimit(
                      item?.writeRateLimitPerHour ?? item?.rateLimitPerHour,
                      {
                          strict: false,
                          defaultLimit:
                              DEFAULT_API_KEY_WRITE_RATE_LIMIT_PER_HOUR,
                          maxLimit: MAX_API_KEY_WRITE_RATE_LIMIT_PER_HOUR,
                          label: '写接口限流阈值',
                      },
                  );
                  const readRateLimitPerHour = normalizeApiKeyRateLimit(
                      item?.readRateLimitPerHour,
                      {
                          strict: false,
                          defaultLimit:
                              DEFAULT_API_KEY_READ_RATE_LIMIT_PER_HOUR,
                          maxLimit: MAX_API_KEY_READ_RATE_LIMIT_PER_HOUR,
                          label: '读接口限流阈值',
                      },
                  );
                  return {
                      ...item,
                      permissions: normalizeApiKeyPermissions(
                          item?.permissions,
                          { strict: false },
                      ),
                      writeRateLimitPerHour,
                      readRateLimitPerHour,
                      rateLimitPerHour: writeRateLimitPerHour,
                      allowedIps: normalizeApiKeyAllowedIps(item?.allowedIps, {
                          strict: false,
                      }),
                      enabled: item?.enabled !== false,
                      expiresAt:
                          typeof item?.expiresAt === 'number' &&
                          Number.isFinite(item.expiresAt) &&
                          item.expiresAt > 0
                              ? Math.floor(item.expiresAt)
                              : null,
                      useCount:
                          typeof item?.useCount === 'number' &&
                          Number.isFinite(item.useCount) &&
                          item.useCount >= 0
                              ? Math.floor(item.useCount)
                              : 0,
                      lastUsedAt:
                          typeof item?.lastUsedAt === 'number' &&
                          Number.isFinite(item.lastUsedAt) &&
                          item.lastUsedAt > 0
                              ? Math.floor(item.lastUsedAt)
                              : null,
                  };
              })
            : [],
    };
}

function loadAuthData() {
    const filePath = getAuthFilePath();
    if (cachedAuthStore && cachedAuthStore.filePath === filePath) {
        return cachedAuthStore.data;
    }

    const fs = getFs();
    let data;
    if (fs && fs.existsSync(filePath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            data = normalizeAuthData(parsed);
        } catch {
            const backupPath = `${filePath}.${Date.now()}.bak`;
            try {
                fs.copyFileSync(filePath, backupPath);
            } catch {
                // ignore
            }
            data = createDefaultAuthData();
            writeFileAtomic(filePath, JSON.stringify(data, null, 2), {
                mode: 0o600,
            });
        }
    } else {
        data = createDefaultAuthData();
        if (fs) {
            writeFileAtomic(filePath, JSON.stringify(data, null, 2), {
                mode: 0o600,
            });
        }
    }

    cachedAuthStore = { filePath, data };
    return data;
}

function persistAuthData(data) {
    const filePath = getAuthFilePath();
    cachedAuthStore = { filePath, data };
    writeFileAtomic(filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
}

export function resetAuthCache() {
    cachedAuthStore = null;
    loginFailures.clear();
}

function hashPassword(password) {
    const crypto = getCrypto();
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
    if (typeof password !== 'string' || typeof storedHash !== 'string') {
        return false;
    }
    const parts = storedHash.split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt') {
        return false;
    }
    const [, salt, expectedHex] = parts;
    const crypto = getCrypto();
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) {
        return false;
    }
    return crypto.timingSafeEqual(derived, expected);
}

function scryptAsync(password, salt, keylen) {
    const crypto = getCrypto();
    return new Promise((resolve, reject) => {
        crypto.scrypt(password, salt, keylen, (err, derivedKey) => {
            if (err) reject(err);
            else resolve(derivedKey);
        });
    });
}

async function verifyPasswordAsync(password, storedHash) {
    if (typeof password !== 'string' || typeof storedHash !== 'string') {
        return false;
    }
    const parts = storedHash.split(':');
    if (parts.length !== 3 || parts[0] !== 'scrypt') {
        return false;
    }
    const [, salt, expectedHex] = parts;
    const crypto = getCrypto();
    const derived = await scryptAsync(password, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) {
        return false;
    }
    return crypto.timingSafeEqual(derived, expected);
}

function safeTokenEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const crypto = getCrypto();
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function getPasswordVersion(user) {
    const crypto = getCrypto();
    return crypto
        .createHash('sha256')
        .update(String(user?.passwordHash || ''))
        .digest('hex')
        .slice(0, 16);
}

function sanitizeUser(user) {
    if (!user) return null;
    const { passwordHash, ...rest } = user;
    return { ...rest };
}

function validateUsername(username) {
    const trimmed = String(username || '').trim();
    if (!USERNAME_RE.test(trimmed)) {
        const err = new Error(
            '用户名需为 2-32 位字母、数字、点、下划线或连字符',
        );
        err.statusCode = 400;
        err.code = 'INVALID_USERNAME';
        throw err;
    }
    return trimmed;
}

function validatePassword(password) {
    if (typeof password !== 'string' || password.length < 6) {
        const err = new Error('密码长度不能少于 6 位');
        err.statusCode = 400;
        err.code = 'INVALID_PASSWORD';
        throw err;
    }
    if (password.length > 128) {
        const err = new Error('密码长度不能超过 128 位');
        err.statusCode = 400;
        err.code = 'INVALID_PASSWORD';
        throw err;
    }
    return password;
}

function makeHttpError(statusCode, code, message) {
    const err = new Error(message);
    err.statusCode = statusCode;
    err.code = code;
    return err;
}

export function isInitialized() {
    const auth = loadAuthData();
    return auth.users.length > 0;
}

export function setupAdmin({ username, password, displayName } = {}) {
    const auth = loadAuthData();
    if (auth.users.length > 0) {
        throw makeHttpError(409, 'ALREADY_INITIALIZED', '系统已完成初始化');
    }

    const cleanUsername = validateUsername(username);
    const validPassword = validatePassword(password);
    const cleanDisplayName =
        String(displayName || '').trim() || cleanUsername;
    const now = Date.now();

    const admin = {
        id: createRandomId('u'),
        username: cleanUsername,
        displayName: cleanDisplayName,
        role: 'admin',
        passwordHash: hashPassword(validPassword),
        subKey: createRandomToken(18),
        disabled: false,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now,
    };

    auth.users.push(admin);
    persistAuthData(auth);

    seedUserStoreFromLegacyIfPresent(admin.id);
    getOrCreateUserContext(admin.id);

    return sanitizeUser(admin);
}

export function authenticateUser({ username, password } = {}) {
    const cleanUsername = String(username || '').trim().toLowerCase();
    if (!cleanUsername || typeof password !== 'string' || !password) {
        throw makeHttpError(401, 'INVALID_CREDENTIALS', '用户名或密码错误');
    }

    const auth = loadAuthData();
    const user = auth.users.find(
        (item) => item.username.toLowerCase() === cleanUsername,
    );
    if (!user || !verifyPassword(password, user.passwordHash)) {
        throw makeHttpError(401, 'INVALID_CREDENTIALS', '用户名或密码错误');
    }
    if (user.disabled) {
        throw makeHttpError(403, 'USER_DISABLED', '该账号已被禁用');
    }

    user.lastLoginAt = Date.now();
    persistAuthData(auth);
    getOrCreateUserContext(user.id);
    return sanitizeUser(user);
}

export async function authenticateUserAsync({ username, password } = {}) {
    const cleanUsername = String(username || '').trim().toLowerCase();
    if (!cleanUsername || typeof password !== 'string' || !password) {
        throw makeHttpError(401, 'INVALID_CREDENTIALS', '用户名或密码错误');
    }

    const auth = loadAuthData();
    const user = auth.users.find(
        (item) => item.username.toLowerCase() === cleanUsername,
    );
    if (!user) {
        // Constant-work dummy derivation to avoid timing-based username enumeration
        await scryptAsync(password, DUMMY_PASSWORD_SALT, 64);
        throw makeHttpError(401, 'INVALID_CREDENTIALS', '用户名或密码错误');
    }
    const passwordOk = await verifyPasswordAsync(password, user.passwordHash);
    if (!passwordOk) {
        throw makeHttpError(401, 'INVALID_CREDENTIALS', '用户名或密码错误');
    }
    if (user.disabled) {
        throw makeHttpError(403, 'USER_DISABLED', '该账号已被禁用');
    }

    user.lastLoginAt = Date.now();
    persistAuthData(auth);
    getOrCreateUserContext(user.id);
    return sanitizeUser(user);
}

export function listUsers() {
    const auth = loadAuthData();
    const linkCounts = new Map();
    for (const link of auth.customLinks) {
        linkCounts.set(link.userId, (linkCounts.get(link.userId) || 0) + 1);
    }
    return auth.users.map((user) => ({
        ...sanitizeUser(user),
        stats: {
            ...getUserDataStats(user.id),
            links: linkCounts.get(user.id) || 0,
        },
    }));
}

export function getUserById(userId) {
    const auth = loadAuthData();
    const user = auth.users.find((item) => item.id === userId);
    return user ? sanitizeUser(user) : null;
}

export function findUserBySubKey(subKey) {
    if (typeof subKey !== 'string' || !subKey) return null;
    const auth = loadAuthData();
    const user = auth.users.find(
        (item) => !item.disabled && safeTokenEqual(item.subKey, subKey),
    );
    return user ? sanitizeUser(user) : null;
}

export function createUser({ username, password, displayName } = {}) {
    const auth = loadAuthData();
    const cleanUsername = validateUsername(username);
    const validPassword = validatePassword(password);
    const exists = auth.users.some(
        (item) => item.username.toLowerCase() === cleanUsername.toLowerCase(),
    );
    if (exists) {
        throw makeHttpError(409, 'DUPLICATE_USER', `用户名 ${cleanUsername} 已存在`);
    }

    const now = Date.now();
    const user = {
        id: createRandomId('u'),
        username: cleanUsername,
        displayName: String(displayName || '').trim() || cleanUsername,
        role: 'user',
        passwordHash: hashPassword(validPassword),
        subKey: createRandomToken(18),
        disabled: false,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: null,
    };

    auth.users.push(user);
    persistAuthData(auth);
    getOrCreateUserContext(user.id);
    return sanitizeUser(user);
}

export function updateUser(
    userId,
    { displayName, disabled, password, rotateSubKey: shouldRotate } = {},
    actorId,
) {
    const auth = loadAuthData();
    const user = auth.users.find((item) => item.id === userId);
    if (!user) {
        throw makeHttpError(404, 'USER_NOT_FOUND', '用户不存在');
    }

    if (typeof disabled === 'boolean') {
        if (disabled && (user.role === 'admin' || user.id === actorId)) {
            throw makeHttpError(400, 'CANNOT_DISABLE_ADMIN', '不能禁用管理员自身');
        }
        user.disabled = disabled;
    }
    if (displayName !== undefined) {
        const trimmed = String(displayName || '').trim();
        user.displayName = trimmed || user.username;
    }
    if (password !== undefined && password !== '') {
        user.passwordHash = hashPassword(validatePassword(password));
    }
    if (shouldRotate) {
        user.subKey = createRandomToken(18);
    }
    user.updatedAt = Date.now();
    persistAuthData(auth);
    return sanitizeUser(user);
}

export function deleteUser(userId, actorId) {
    const auth = loadAuthData();
    const index = auth.users.findIndex((item) => item.id === userId);
    if (index === -1) {
        throw makeHttpError(404, 'USER_NOT_FOUND', '用户不存在');
    }
    const target = auth.users[index];
    if (target.role === 'admin' || target.id === actorId) {
        throw makeHttpError(400, 'CANNOT_DELETE_ADMIN', '不能删除管理员账号');
    }

    auth.users.splice(index, 1);
    auth.customLinks = auth.customLinks.filter(
        (link) => link.userId !== userId,
    );
    auth.apiKeys = auth.apiKeys.filter((item) => item.userId !== userId);
    persistAuthData(auth);

    stopUserArtifactCronJobs(userId);
    deleteUserStorage(userId);
    return sanitizeUser(target);
}

export function changeOwnPassword(userId, { currentPassword, newPassword } = {}) {
    const auth = loadAuthData();
    const user = auth.users.find((item) => item.id === userId);
    if (!user) {
        throw makeHttpError(404, 'USER_NOT_FOUND', '用户不存在');
    }
    if (!verifyPassword(currentPassword, user.passwordHash)) {
        throw makeHttpError(400, 'INVALID_PASSWORD', '当前密码不正确');
    }
    user.passwordHash = hashPassword(validatePassword(newPassword));
    user.updatedAt = Date.now();
    persistAuthData(auth);
    return sanitizeUser(user);
}

export function rotateOwnSubKey(userId) {
    const auth = loadAuthData();
    const user = auth.users.find((item) => item.id === userId);
    if (!user) {
        throw makeHttpError(404, 'USER_NOT_FOUND', '用户不存在');
    }
    user.subKey = createRandomToken(18);
    user.updatedAt = Date.now();
    persistAuthData(auth);
    return sanitizeUser(user);
}

export function signSessionToken(user) {
    const auth = loadAuthData();
    const fullUser = auth.users.find((item) => item.id === user.id);
    if (!fullUser) {
        throw new Error('Cannot sign session for unknown user');
    }
    const crypto = getCrypto();
    const payload = Buffer.from(
        JSON.stringify({
            uid: fullUser.id,
            pv: getPasswordVersion(fullUser),
            exp: Date.now() + getSessionTtlMs(),
        }),
        'utf8',
    ).toString('base64url');
    const sig = crypto
        .createHmac('sha256', auth.sessionSecret)
        .update(payload)
        .digest('base64url');
    return `${payload}.${sig}`;
}

export function parseCookies(cookieHeader) {
    const result = {};
    if (typeof cookieHeader !== 'string' || !cookieHeader) {
        return result;
    }
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const name = part.slice(0, idx).trim();
        const rawVal = part.slice(idx + 1).trim();
        try {
            result[name] = decodeURIComponent(rawVal);
        } catch {
            result[name] = rawVal;
        }
    }
    return result;
}

export function verifySessionCookie(cookieHeader) {
    const cookies = parseCookies(cookieHeader);
    const token = cookies[SESSION_COOKIE_NAME];
    if (!token || typeof token !== 'string') return null;

    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return null;

    const auth = loadAuthData();
    const crypto = getCrypto();
    const expectedSig = crypto
        .createHmac('sha256', auth.sessionSecret)
        .update(payloadB64)
        .digest('base64url');

    const actualBuf = Buffer.from(sigB64, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (
        actualBuf.length !== expectedBuf.length ||
        !crypto.timingSafeEqual(actualBuf, expectedBuf)
    ) {
        return null;
    }

    let payload;
    try {
        payload = JSON.parse(
            Buffer.from(payloadB64, 'base64url').toString('utf8'),
        );
    } catch {
        return null;
    }

    if (
        !payload ||
        typeof payload.uid !== 'string' ||
        typeof payload.exp !== 'number' ||
        payload.exp <= Date.now()
    ) {
        return null;
    }

    const user = auth.users.find((item) => item.id === payload.uid);
    if (!user || user.disabled) return null;
    if (payload.pv !== getPasswordVersion(user)) return null;

    return sanitizeUser(user);
}

function isSecureRequest(req) {
    if (!req) return false;
    if (req.secure) return true;
    const xfProto = req.headers?.['x-forwarded-proto'];
    if (typeof xfProto === 'string') {
        return xfProto
            .split(',')
            .some((item) => item.trim().toLowerCase() === 'https');
    }
    return false;
}

export function buildSessionCookieHeader(user, req) {
    const token = signSessionToken(user);
    const maxAgeSec = Math.floor(getSessionTtlMs() / 1000);
    const attrs = [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${maxAgeSec}`,
    ];
    if (isSecureRequest(req)) {
        attrs.push('Secure');
    }
    return attrs.join('; ');
}

export function buildClearSessionCookieHeader(req) {
    const attrs = [
        `${SESSION_COOKIE_NAME}=`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        'Max-Age=0',
    ];
    if (isSecureRequest(req)) {
        attrs.push('Secure');
    }
    return attrs.join('; ');
}

export function getTrustedProxyHops() {
    try {
        const raw = eval('process.env.SUB_STORE_TRUST_PROXY');
        if (raw === undefined || raw === null) return 0;
        const text = String(raw).trim().toLowerCase();
        if (!text || ['false', '0', 'no', 'off'].includes(text)) return 0;
        if (['true', 'yes', 'on'].includes(text)) return 1;
        const num = Number(text);
        if (Number.isInteger(num) && num > 0) {
            return Math.min(num, 10);
        }
    } catch {
        // ignore
    }
    return 0;
}

export function getClientIp(req) {
    const trustedHops = getTrustedProxyHops();
    if (trustedHops > 0) {
        const xf = req?.headers?.['x-forwarded-for'];
        if (typeof xf === 'string' && xf.trim()) {
            const ips = xf
                .split(',')
                .map((part) => part.trim())
                .filter(Boolean);
            if (ips.length > 0) {
                return ips[Math.max(0, ips.length - trustedHops)];
            }
        }
    }
    return req?.socket?.remoteAddress || 'unknown';
}

function getRateLimitKeys(ip, username) {
    const keys = [];
    if (ip) keys.push(`ip:${ip}`);
    const cleanUser = String(username || '').trim().toLowerCase();
    if (cleanUser) keys.push(`user:${cleanUser}`);
    return keys;
}

function pruneLoginFailures(now) {
    for (const [key, timestamps] of loginFailures.entries()) {
        const recent = timestamps.filter((ts) => now - ts < LOGIN_RATE_WINDOW_MS);
        if (recent.length === 0) {
            loginFailures.delete(key);
        } else if (recent.length !== timestamps.length) {
            loginFailures.set(key, recent);
        }
    }
    while (loginFailures.size >= MAX_LOGIN_RATE_ENTRIES) {
        const oldestKey = loginFailures.keys().next().value;
        if (oldestKey === undefined) break;
        loginFailures.delete(oldestKey);
    }
}

export function checkLoginRateLimit(ip, username = '') {
    const now = Date.now();
    const keys = getRateLimitKeys(ip, username);
    let maxRetryAfterSec = 0;

    for (const key of keys) {
        const record = loginFailures.get(key);
        if (!record) continue;

        const recent = record.filter((ts) => now - ts < LOGIN_RATE_WINDOW_MS);
        if (recent.length === 0) {
            loginFailures.delete(key);
            continue;
        }
        loginFailures.set(key, recent);
        if (recent.length >= LOGIN_MAX_ATTEMPTS) {
            const retryAfterSec = Math.ceil(
                (LOGIN_RATE_WINDOW_MS - (now - recent[0])) / 1000,
            );
            if (retryAfterSec > maxRetryAfterSec) {
                maxRetryAfterSec = retryAfterSec;
            }
        }
    }

    if (maxRetryAfterSec > 0) {
        return { allowed: false, retryAfterSec: maxRetryAfterSec };
    }
    return { allowed: true };
}

export function recordLoginFailure(ip, username = '') {
    const now = Date.now();
    if (loginFailures.size >= MAX_LOGIN_RATE_ENTRIES) {
        pruneLoginFailures(now);
    }
    const keys = getRateLimitKeys(ip, username);
    for (const key of keys) {
        const record = loginFailures.get(key) || [];
        const recent = record.filter((ts) => now - ts < LOGIN_RATE_WINDOW_MS);
        recent.push(now);
        loginFailures.set(key, recent);
    }
}

export function clearLoginFailures(ip, username = '') {
    const keys = getRateLimitKeys(ip, username);
    for (const key of keys) {
        loginFailures.delete(key);
    }
}

function normalizeExpiresAt(expiresAt) {
    if (expiresAt === null || expiresAt === undefined || expiresAt === '') {
        return null;
    }
    const num = Number(expiresAt);
    if (!Number.isFinite(num) || num <= 0) {
        throw makeHttpError(400, 'INVALID_EXPIRES_AT', '过期时间格式无效');
    }
    return Math.floor(num);
}

function normalizeLinkQuery(query) {
    return String(query || '')
        .trim()
        .replace(/^\?+/, '');
}

function normalizeSelectionMode(mode, { strict = false } = {}) {
    if (mode == null || mode === '') {
        return 'all';
    }
    if (VALID_SELECTION_MODES.includes(mode)) {
        return mode;
    }
    if (strict) {
        throw makeHttpError(
            400,
            'INVALID_SELECTION_MODE',
            '不支持的节点筛选模式',
        );
    }
    return 'all';
}

function normalizeNodeKeyList(list) {
    if (!Array.isArray(list)) {
        return [];
    }
    const seen = new Set();
    const result = [];
    for (const item of list) {
        const key = String(item ?? '').trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        result.push(key);
    }
    return result;
}

export function migrateNodeSelections(userId, groups, currentLink) {
    const auth = loadAuthData();
    const migrations = {};
    let available;
    let changed = false;
    for (const link of auth.customLinks) {
        if (link.userId !== userId) continue;
        if (currentLink && link.id !== currentLink.id) continue;
        for (const field of ['selectedNodes', 'excludedNodes']) {
            const keys = (currentLink || link)[field];
            if (!keys.some(isLegacyNodeKey)) continue;
            available ??= new Set(
                groups.flatMap((nodes) => nodes.map((n) => n.key)),
            );
            let migrated = false;
            const next = keys.flatMap((key) => {
                const matches = resolveLegacyNodeKey(
                    key,
                    available,
                    field === 'excludedNodes',
                );
                if (!matches) return [key];
                (migrations[field] ??= new Map()).set(key, matches);
                migrated = true;
                return matches;
            });
            // 公开导出等待订阅期间，用户可能已保存了新的选择。
            if (migrated && link[field] === keys) {
                link[field] = normalizeNodeKeyList(next);
                changed = true;
            }
        }
    }
    if (changed) persistAuthData(auth);
    for (const field of Object.keys(migrations)) {
        migrations[field] = Array.from(migrations[field]);
    }
    return migrations;
}

function normalizeExcludeFilter(raw, { strict = false } = {}) {
    const check = validateSafeRegexPattern(raw);
    if (!check.valid) {
        if (strict) {
            throw makeHttpError(400, 'INVALID_EXCLUDE_FILTER', check.reason);
        }
        return '';
    }
    return check.pattern;
}

function validateLinkSource(sourceType, sourceName) {
    if (!VALID_LINK_SOURCE_TYPES.includes(sourceType)) {
        throw makeHttpError(400, 'INVALID_SOURCE_TYPE', '不支持的订阅源类型');
    }
    const cleanSourceName = String(sourceName || '').trim();
    if (sourceType !== 'all' && !cleanSourceName) {
        throw makeHttpError(400, 'MISSING_SOURCE_NAME', '请选择具体订阅/组合/文件名称');
    }
    return {
        sourceType,
        sourceName: sourceType === 'all' ? '' : cleanSourceName,
    };
}

export function listCustomLinks(userId) {
    const auth = loadAuthData();
    return auth.customLinks
        .filter((link) => link.userId === userId)
        .map((link) => ({ ...link }));
}

export function createCustomLink(
    userId,
    {
        name,
        sourceType = 'all',
        sourceName = '',
        target = '',
        query = '',
        expiresAt = null,
        selectionMode = 'all',
        selectedSubs = [],
        selectedNodes = [],
        excludedNodes = [],
        excludeFilter = '',
    } = {},
) {
    const auth = loadAuthData();
    const owner = auth.users.find((u) => u.id === userId && !u.disabled);
    if (!owner) {
        throw makeHttpError(404, 'USER_NOT_FOUND', '用户不存在');
    }

    const validatedSource = validateLinkSource(sourceType, sourceName);
    const normalizedMode = normalizeSelectionMode(selectionMode, {
        strict: true,
    });
    const normalizedSubs = normalizeNodeKeyList(selectedSubs);
    const normalizedSelected = normalizeNodeKeyList(selectedNodes);
    const normalizedExcluded = normalizeNodeKeyList(excludedNodes);
    const normalizedExcludeFilter = normalizeExcludeFilter(excludeFilter, {
        strict: true,
    });
    const cleanName = String(name || '').trim() || (
        validatedSource.sourceType === 'all'
            ? '全部订阅聚合'
            : validatedSource.sourceName
    );
    const now = Date.now();
    const link = {
        id: createRandomId('lnk'),
        userId,
        token: createRandomToken(18),
        name: cleanName,
        sourceType: validatedSource.sourceType,
        sourceName: validatedSource.sourceName,
        target: String(target || '').trim(),
        query: normalizeLinkQuery(query),
        selectionMode: normalizedMode,
        selectedSubs: normalizedSubs,
        selectedNodes: normalizedSelected,
        excludedNodes: normalizedExcluded,
        excludeFilter: normalizedExcludeFilter,
        enabled: true,
        expiresAt: normalizeExpiresAt(expiresAt),
        accessCount: 0,
        lastAccessAt: null,
        createdAt: now,
        updatedAt: now,
    };

    auth.customLinks.unshift(link);
    persistAuthData(auth);
    return { ...link };
}

export function updateCustomLink(userId, linkId, patch = {}) {
    const auth = loadAuthData();
    const link = auth.customLinks.find(
        (item) => item.id === linkId && item.userId === userId,
    );
    if (!link) {
        throw makeHttpError(404, 'LINK_NOT_FOUND', '统一订阅链接不存在');
    }

    if (patch.name !== undefined) {
        const cleanName = String(patch.name || '').trim();
        if (!cleanName) {
            throw makeHttpError(400, 'INVALID_NAME', '链接名称不能为空');
        }
        link.name = cleanName;
    }

    if (patch.sourceType !== undefined || patch.sourceName !== undefined) {
        const nextType =
            patch.sourceType !== undefined ? patch.sourceType : link.sourceType;
        const nextName =
            patch.sourceName !== undefined ? patch.sourceName : link.sourceName;
        const validated = validateLinkSource(nextType, nextName);
        link.sourceType = validated.sourceType;
        link.sourceName = validated.sourceName;
    }

    if (patch.target !== undefined) {
        link.target = String(patch.target || '').trim();
    }
    if (patch.query !== undefined) {
        link.query = normalizeLinkQuery(patch.query);
    }
    if (patch.selectionMode !== undefined) {
        link.selectionMode = normalizeSelectionMode(patch.selectionMode, {
            strict: true,
        });
    }
    if (patch.selectedSubs !== undefined) {
        link.selectedSubs = normalizeNodeKeyList(patch.selectedSubs);
    }
    if (patch.selectedNodes !== undefined) {
        link.selectedNodes = normalizeNodeKeyList(patch.selectedNodes);
    }
    if (patch.excludedNodes !== undefined) {
        link.excludedNodes = normalizeNodeKeyList(patch.excludedNodes);
    }
    if (patch.excludeFilter !== undefined) {
        link.excludeFilter = normalizeExcludeFilter(patch.excludeFilter, {
            strict: true,
        });
    }
    if (typeof patch.enabled === 'boolean') {
        link.enabled = patch.enabled;
    }
    if (patch.expiresAt !== undefined) {
        link.expiresAt = normalizeExpiresAt(patch.expiresAt);
    }
    if (patch.rotateToken) {
        link.token = createRandomToken(18);
    }

    link.updatedAt = Date.now();
    persistAuthData(auth);
    return { ...link };
}

export function renameSubInCustomLinks(userId, oldSubName, newSubName) {
    if (
        !userId ||
        typeof oldSubName !== 'string' ||
        typeof newSubName !== 'string' ||
        !oldSubName ||
        !newSubName ||
        oldSubName === newSubName
    ) {
        return;
    }
    const auth = loadAuthData();
    let changed = false;

    for (const link of auth.customLinks) {
        if (link.userId !== userId) continue;

        for (const field of ['selectedNodes', 'excludedNodes']) {
            const keys = link[field];
            const next = keys.map((key) =>
                renameNodeKey(key, oldSubName, newSubName),
            );
            if (next.some((key, i) => key !== keys[i])) {
                link[field] = normalizeNodeKeyList(next);
                changed = true;
            }
        }

        if (Array.isArray(link.selectedSubs)) {
            let subsChanged = false;
            const nextSubs = link.selectedSubs.map((subName) => {
                if (subName === oldSubName) {
                    subsChanged = true;
                    return newSubName;
                }
                return subName;
            });
            if (subsChanged) {
                link.selectedSubs = normalizeNodeKeyList(nextSubs);
                changed = true;
            }
        }

        if (link.sourceType === 'sub' && link.sourceName === oldSubName) {
            link.sourceName = newSubName;
            changed = true;
        }
    }

    if (changed) {
        persistAuthData(auth);
    }
}

export function deleteCustomLink(userId, linkId) {
    const auth = loadAuthData();
    const index = auth.customLinks.findIndex(
        (item) => item.id === linkId && item.userId === userId,
    );
    if (index === -1) {
        throw makeHttpError(404, 'LINK_NOT_FOUND', '统一订阅链接不存在');
    }
    const [removed] = auth.customLinks.splice(index, 1);
    for (const apiKey of auth.apiKeys) {
        if (apiKey.userId !== userId) continue;
        const linkScope = apiKey.permissions?.links;
        if (linkScope && Array.isArray(linkScope.ids)) {
            const nextIds = linkScope.ids.filter((id) => id !== linkId);
            if (nextIds.length !== linkScope.ids.length) {
                linkScope.ids = nextIds;
                apiKey.updatedAt = Date.now();
            }
        }
    }
    persistAuthData(auth);
    return { ...removed };
}

export function resolveCustomLinkByToken(token, { recordAccess = true } = {}) {
    if (typeof token !== 'string' || !token) return null;
    const auth = loadAuthData();
    const link = auth.customLinks.find((item) =>
        safeTokenEqual(item.token, token),
    );
    if (!link || !link.enabled) return null;
    if (link.expiresAt != null && Date.now() > link.expiresAt) return null;

    const owner = auth.users.find(
        (user) => user.id === link.userId && !user.disabled,
    );
    if (!owner) return null;

    if (recordAccess) {
        link.accessCount = Number(link.accessCount || 0) + 1;
        link.lastAccessAt = Date.now();
        persistAuthData(auth);
    }

    return {
        link: { ...link },
        owner: sanitizeUser(owner),
    };
}

export function findShareTokenOwner({ token, pathname, type, name } = {}) {
    if (!token) return null;
    const auth = loadAuthData();
    for (const user of auth.users) {
        if (user.disabled) continue;
        const matched = runWithUserContext(user.id, () =>
            findShareToken({ token, pathname, type, name }),
        );
        if (matched) {
            return { userId: user.id };
        }
    }
    return null;
}

/* -------------------- Scoped API Keys -------------------- */

function hashApiKeySecret(rawSecret) {
    const crypto = getCrypto();
    return crypto
        .createHash('sha256')
        .update(String(rawSecret || ''), 'utf8')
        .digest('hex');
}

function generateApiKeySecret() {
    const secret = `${API_KEY_PREFIX}${createRandomToken(32)}`;
    return {
        secret,
        keyHash: hashApiKeySecret(secret),
        keyPrefix: secret.slice(0, 12),
        keyLast4: secret.slice(-4),
    };
}

function sanitizeApiKey(record) {
    if (!record) return null;
    const { keyHash, ...rest } = record;
    const prefix = typeof rest.keyPrefix === 'string' ? rest.keyPrefix : '';
    const last4 = typeof rest.keyLast4 === 'string' ? rest.keyLast4 : '';
    const writeRateLimitPerHour = normalizeApiKeyRateLimit(
        rest.writeRateLimitPerHour ?? rest.rateLimitPerHour,
        {
            strict: false,
            defaultLimit: DEFAULT_API_KEY_WRITE_RATE_LIMIT_PER_HOUR,
            maxLimit: MAX_API_KEY_WRITE_RATE_LIMIT_PER_HOUR,
            label: '写接口限流阈值',
        },
    );
    const readRateLimitPerHour = normalizeApiKeyRateLimit(
        rest.readRateLimitPerHour,
        {
            strict: false,
            defaultLimit: DEFAULT_API_KEY_READ_RATE_LIMIT_PER_HOUR,
            maxLimit: MAX_API_KEY_READ_RATE_LIMIT_PER_HOUR,
            label: '读接口限流阈值',
        },
    );
    return {
        ...rest,
        permissions: normalizeApiKeyPermissions(rest.permissions, {
            strict: false,
        }),
        writeRateLimitPerHour,
        readRateLimitPerHour,
        rateLimitPerHour: writeRateLimitPerHour,
        allowedIps: normalizeApiKeyAllowedIps(rest.allowedIps, {
            strict: false,
        }),
        maskedKey: prefix || last4 ? `${prefix}••••${last4}` : '••••',
    };
}

function parseIpv4ToBigInt(ip) {
    const parts = String(ip || '').split('.');
    if (parts.length !== 4) return null;
    let value = 0n;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        if (part.length > 1 && part.startsWith('0')) return null;
        const num = Number(part);
        if (num < 0 || num > 255) return null;
        value = (value << 8n) + BigInt(num);
    }
    return value;
}

function expandIpv6ToHextets(rawIp) {
    let ip = String(rawIp || '').trim().toLowerCase();
    const zoneIdx = ip.indexOf('%');
    if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
    if (!ip) return null;

    // Handle IPv4-embedded suffix (e.g. ::ffff:192.0.2.128)
    const lastColon = ip.lastIndexOf(':');
    if (lastColon >= 0 && ip.includes('.')) {
        const ipv4Part = ip.slice(lastColon + 1);
        const v4 = parseIpv4ToBigInt(ipv4Part);
        if (v4 === null) return null;
        const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
        const lo = Number(v4 & 0xffffn).toString(16);
        ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
    }

    const halves = ip.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

    let full;
    if (halves.length === 2) {
        const missing = 8 - (left.length + right.length);
        if (missing < 1) return null;
        full = [...left, ...new Array(missing).fill('0'), ...right];
    } else {
        if (left.length !== 8) return null;
        full = left;
    }

    const out = [];
    for (const seg of full) {
        if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
        out.push(parseInt(seg, 16));
    }
    return out;
}

function parseIpv6ToBigInt(ip) {
    const hextets = expandIpv6ToHextets(ip);
    if (!hextets) return null;
    let value = 0n;
    for (const h of hextets) {
        value = (value << 16n) + BigInt(h);
    }
    return value;
}

export function normalizeIpAddress(rawIp) {
    const trimmed = String(rawIp || '')
        .trim()
        .replace(/^\[|\]$/g, '');
    if (!trimmed) return '';
    const noZone = trimmed.includes('%')
        ? trimmed.slice(0, trimmed.indexOf('%'))
        : trimmed;
    const v4 = parseIpv4ToBigInt(noZone);
    if (v4 !== null) {
        return { version: 4, value: v4, text: noZone };
    }
    const v6 = parseIpv6ToBigInt(noZone);
    if (v6 !== null) {
        // Normalize IPv4-mapped IPv6 (::ffff:a.b.c.d) to IPv4 for matching
        if (v6 >> 32n === 0xffffn) {
            const v4Mapped = v6 & 0xffffffffn;
            const text = [
                Number((v4Mapped >> 24n) & 0xffn),
                Number((v4Mapped >> 16n) & 0xffn),
                Number((v4Mapped >> 8n) & 0xffn),
                Number(v4Mapped & 0xffn),
            ].join('.');
            return { version: 4, value: v4Mapped, text };
        }
        return { version: 6, value: v6, text: noZone.toLowerCase() };
    }
    return null;
}

function parseIpOrCidrRule(rawRule) {
    const text = String(rawRule || '').trim();
    if (!text) return null;
    const slashIdx = text.indexOf('/');
    if (slashIdx === -1) {
        const parsed = normalizeIpAddress(text);
        if (!parsed) return null;
        return {
            version: parsed.version,
            network: parsed.value,
            prefix: parsed.version === 4 ? 32 : 128,
            text,
        };
    }
    if (text.indexOf('/', slashIdx + 1) !== -1) return null;
    const ipPart = text.slice(0, slashIdx).trim();
    const prefixPart = text.slice(slashIdx + 1).trim();
    if (!/^\d+$/.test(prefixPart)) return null;
    const parsedIp = normalizeIpAddress(ipPart);
    if (!parsedIp) return null;
    const maxPrefix = parsedIp.version === 4 ? 32 : 128;
    const prefix = Number(prefixPart);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
        return null;
    }
    const totalBits = BigInt(maxPrefix);
    const shift = totalBits - BigInt(prefix);
    const mask =
        prefix === 0
            ? 0n
            : ((1n << totalBits) - 1n) ^ ((1n << shift) - 1n);
    return {
        version: parsedIp.version,
        network: parsedIp.value & mask,
        mask,
        prefix,
        text: `${ipPart}/${prefix}`,
    };
}

export function isValidIpOrCidr(rawRule) {
    return parseIpOrCidrRule(rawRule) !== null;
}

export function isIpAllowedByList(clientIp, allowedIps) {
    if (!Array.isArray(allowedIps) || allowedIps.length === 0) {
        return true;
    }
    const parsedClient = normalizeIpAddress(clientIp);
    if (!parsedClient) {
        return false;
    }
    for (const rawRule of allowedIps) {
        const rule = parseIpOrCidrRule(rawRule);
        if (!rule) continue;
        if (rule.version !== parsedClient.version) continue;
        if (rule.mask !== undefined) {
            if ((parsedClient.value & rule.mask) === rule.network) {
                return true;
            }
        } else if (parsedClient.value === rule.network) {
            return true;
        }
    }
    return false;
}

function normalizeApiKeyRateLimit(
    rawLimit,
    {
        strict = false,
        defaultLimit = DEFAULT_API_KEY_WRITE_RATE_LIMIT_PER_HOUR,
        maxLimit = MAX_API_KEY_WRITE_RATE_LIMIT_PER_HOUR,
        label = '限流阈值',
    } = {},
) {
    if (rawLimit === undefined || rawLimit === null || rawLimit === '') {
        return defaultLimit;
    }
    const num = Number(rawLimit);
    if (!Number.isInteger(num) || num < 1 || num > maxLimit) {
        if (strict) {
            throw makeHttpError(
                400,
                'INVALID_RATE_LIMIT',
                `${label}必须是 1-${maxLimit} 之间的整数（次/小时）`,
            );
        }
        return defaultLimit;
    }
    return num;
}

function normalizeSubAllowedFields(rawFields, { strict = false } = {}) {
    if (rawFields === undefined || rawFields === null) {
        return [];
    }
    if (!Array.isArray(rawFields)) {
        if (strict) {
            throw makeHttpError(
                400,
                'INVALID_PERMISSIONS',
                '额外可写字段权限格式无效，需为字符串数组',
            );
        }
        return [];
    }
    const aliasMap = {
        displayName: 'displayName',
        nodePrefix: 'nodePrefix',
        prefix: 'nodePrefix',
        excludeFilter: 'excludeFilter',
        exclude: 'excludeFilter',
    };
    const seen = new Set();
    const result = [];
    for (const item of rawFields) {
        const rawKey = String(item ?? '').trim();
        if (!rawKey) continue;
        const canonical = aliasMap[rawKey];
        if (!canonical || !VALID_API_KEY_SUB_EXTRA_FIELDS.includes(canonical)) {
            if (strict) {
                throw makeHttpError(
                    400,
                    'INVALID_PERMISSIONS',
                    `不支持的额外可写字段: ${rawKey}（可选：displayName, nodePrefix, excludeFilter）`,
                );
            }
            continue;
        }
        if (!seen.has(canonical)) {
            seen.add(canonical);
            result.push(canonical);
        }
    }
    return result;
}

function normalizeApiKeyAllowedIps(rawAllowedIps, { strict = false } = {}) {
    if (rawAllowedIps === undefined || rawAllowedIps === null || rawAllowedIps === '') {
        return [];
    }
    let list;
    if (Array.isArray(rawAllowedIps)) {
        list = rawAllowedIps;
    } else if (typeof rawAllowedIps === 'string') {
        list = rawAllowedIps.split(/[\r\n,;]+/);
    } else {
        if (strict) {
            throw makeHttpError(
                400,
                'INVALID_IP_ALLOWLIST',
                'IP 白名单格式无效，请传入 IP 或 CIDR 数组',
            );
        }
        return [];
    }

    const seen = new Set();
    const result = [];
    for (const item of list) {
        const text = String(item ?? '').trim();
        if (!text) continue;
        if (!isValidIpOrCidr(text)) {
            if (strict) {
                throw makeHttpError(
                    400,
                    'INVALID_IP_ALLOWLIST',
                    `IP 白名单项无效: ${text}（支持 IPv4 / IPv6 / CIDR）`,
                );
            }
            continue;
        }
        if (!seen.has(text)) {
            seen.add(text);
            result.push(text);
        }
    }
    if (strict && result.length > MAX_API_KEY_ALLOWED_IPS) {
        throw makeHttpError(
            400,
            'INVALID_IP_ALLOWLIST',
            `IP 白名单最多支持 ${MAX_API_KEY_ALLOWED_IPS} 条规则`,
        );
    }
    return result;
}

export function extractApiKeyFromRequest(req) {
    const headers = req?.headers || {};
    const rawAuth = headers.authorization ?? headers.Authorization;
    if (typeof rawAuth === 'string') {
        const trimmedAuth = rawAuth.trim();
        if (/^bearer(?:\s+|$)/i.test(trimmedAuth)) {
            const token = trimmedAuth.replace(/^bearer\s*/i, '').trim();
            return { presented: true, token };
        }
    }
    const rawXKey = headers['x-api-key'] ?? headers['X-API-Key'];
    if (typeof rawXKey === 'string') {
        return { presented: true, token: rawXKey.trim() };
    }
    if (Array.isArray(rawXKey) && rawXKey.length > 0) {
        return { presented: true, token: String(rawXKey[0] || '').trim() };
    }
    return { presented: false, token: '' };
}

function normalizeScopeActions(rawActions, { strict = false, label = '' } = {}) {
    if (!Array.isArray(rawActions)) {
        if (strict && rawActions !== undefined && rawActions !== null) {
            throw makeHttpError(
                400,
                'INVALID_PERMISSIONS',
                `${label}权限操作列表格式无效`,
            );
        }
        return [];
    }
    const seen = new Set();
    const result = [];
    for (const item of rawActions) {
        const action = String(item ?? '').trim().toLowerCase();
        if (!action) continue;
        if (!VALID_API_KEY_ACTIONS.includes(action)) {
            if (strict) {
                throw makeHttpError(
                    400,
                    'INVALID_PERMISSIONS',
                    `不支持的${label}操作权限: ${action}`,
                );
            }
            continue;
        }
        if (!seen.has(action)) {
            seen.add(action);
            result.push(action);
        }
    }
    return result;
}

function normalizeScopeMode(rawMode, { strict = false, label = '' } = {}) {
    if (rawMode === undefined || rawMode === null || rawMode === '') {
        return 'none';
    }
    const mode = String(rawMode).trim().toLowerCase();
    if (VALID_API_KEY_SCOPE_MODES.includes(mode)) {
        return mode;
    }
    if (strict) {
        throw makeHttpError(
            400,
            'INVALID_PERMISSIONS',
            `不支持的${label}授权范围模式`,
        );
    }
    return 'none';
}

export function normalizeApiKeyPermissions(
    rawPermissions,
    { strict = false, allowedSubNames = null, allowedLinkIds = null } = {},
) {
    const src =
        rawPermissions && typeof rawPermissions === 'object'
            ? rawPermissions
            : {};

    const rawSubs = src.subs && typeof src.subs === 'object' ? src.subs : {};
    const subsMode = normalizeScopeMode(rawSubs.mode, {
        strict,
        label: '订阅储备池',
    });
    let subsActions = normalizeScopeActions(rawSubs.actions, {
        strict,
        label: '订阅储备池',
    });
    let subsNames = normalizeNodeKeyList(rawSubs.names);
    let subsAllowedFields = normalizeSubAllowedFields(rawSubs.allowedFields, {
        strict,
    });

    if (subsMode === 'none') {
        subsNames = [];
        subsActions = [];
        subsAllowedFields = [];
    } else if (subsMode === 'selected') {
        if (subsActions.includes('create')) {
            if (strict) {
                throw makeHttpError(
                    400,
                    'INVALID_PERMISSIONS',
                    '指定订阅范围时不支持授予“新建 (create)”权限',
                );
            }
            subsActions = subsActions.filter((a) => a !== 'create');
        }
        if (strict && subsNames.length === 0) {
            throw makeHttpError(
                400,
                'INVALID_PERMISSIONS',
                '请至少选择一个授权订阅',
            );
        }
        if (strict && subsActions.length === 0) {
            throw makeHttpError(
                400,
                'INVALID_PERMISSIONS',
                '请至少选择一项订阅操作权限',
            );
        }
        if (!subsActions.includes('write')) {
            subsAllowedFields = [];
        }
        if (strict && allowedSubNames instanceof Set) {
            for (const name of subsNames) {
                if (!allowedSubNames.has(name)) {
                    throw makeHttpError(
                        400,
                        'INVALID_PERMISSIONS',
                        `授权订阅不存在: ${name}`,
                    );
                }
            }
        }
    } else if (subsMode === 'all') {
        subsNames = [];
        subsAllowedFields = [];
        if (strict && subsActions.length === 0) {
            throw makeHttpError(
                400,
                'INVALID_PERMISSIONS',
                '请至少选择一项订阅操作权限',
            );
        }
    }

    const rawLinks =
        src.links && typeof src.links === 'object' ? src.links : {};
    const linksMode = normalizeScopeMode(rawLinks.mode, {
        strict,
        label: '统一出口',
    });
    let linksActions = normalizeScopeActions(rawLinks.actions, {
        strict,
        label: '统一出口',
    });
    let linksIds = normalizeNodeKeyList(rawLinks.ids);

    if (linksMode === 'none') {
        linksIds = [];
        linksActions = [];
    } else if (linksMode === 'selected') {
        if (linksActions.includes('create')) {
            if (strict) {
                throw makeHttpError(
                    400,
                    'INVALID_PERMISSIONS',
                    '指定统一出口范围时不支持授予“新建 (create)”权限',
                );
            }
            linksActions = linksActions.filter((a) => a !== 'create');
        }
        if (strict && linksIds.length === 0) {
            throw makeHttpError(
                400,
                'INVALID_PERMISSIONS',
                '请至少选择一个授权统一出口',
            );
        }
        if (strict && linksActions.length === 0) {
            throw makeHttpError(
                400,
                'INVALID_PERMISSIONS',
                '请至少选择一项统一出口操作权限',
            );
        }
        if (strict && allowedLinkIds instanceof Set) {
            for (const id of linksIds) {
                if (!allowedLinkIds.has(id)) {
                    throw makeHttpError(
                        400,
                        'INVALID_PERMISSIONS',
                        `授权统一出口不存在: ${id}`,
                    );
                }
            }
        }
    } else if (linksMode === 'all') {
        linksIds = [];
        if (strict && linksActions.length === 0) {
            throw makeHttpError(
                400,
                'INVALID_PERMISSIONS',
                '请至少选择一项统一出口操作权限',
            );
        }
    }

    const hasAnyPermission =
        (subsMode !== 'none' && subsActions.length > 0) ||
        (linksMode !== 'none' && linksActions.length > 0);
    if (strict && !hasAnyPermission) {
        throw makeHttpError(
            400,
            'INVALID_PERMISSIONS',
            '请至少为订阅储备池或统一出口授予一项权限',
        );
    }

    return {
        subs: {
            mode: subsMode,
            names: subsNames,
            actions: subsActions,
            allowedFields: subsAllowedFields,
        },
        links: {
            mode: linksMode,
            ids: linksIds,
            actions: linksActions,
        },
    };
}

export function listApiKeys(userId) {
    const auth = loadAuthData();
    return auth.apiKeys
        .filter((item) => item.userId === userId)
        .map((item) => sanitizeApiKey(item));
}

export function getApiKeyById(userId, keyId) {
    const auth = loadAuthData();
    const record = auth.apiKeys.find(
        (item) => item.id === keyId && item.userId === userId,
    );
    return record ? sanitizeApiKey(record) : null;
}

export function createApiKey(
    userId,
    {
        name,
        permissions,
        expiresAt = null,
        writeRateLimitPerHour,
        readRateLimitPerHour,
        rateLimitPerHour,
        allowedIps,
    } = {},
    { allowedSubNames = null, allowedLinkIds = null } = {},
) {
    const auth = loadAuthData();
    const owner = auth.users.find((u) => u.id === userId && !u.disabled);
    if (!owner) {
        throw makeHttpError(404, 'USER_NOT_FOUND', '用户不存在');
    }

    const existingCount = auth.apiKeys.filter(
        (item) => item.userId === userId,
    ).length;
    if (existingCount >= MAX_API_KEYS_PER_USER) {
        throw makeHttpError(
            400,
            'API_KEY_LIMIT_EXCEEDED',
            `每个用户最多创建 ${MAX_API_KEYS_PER_USER} 个 API 密钥`,
        );
    }

    const cleanName = String(name || '').trim();
    if (!cleanName) {
        throw makeHttpError(400, 'INVALID_NAME', 'API 密钥名称不能为空');
    }
    if (cleanName.length > 64) {
        throw makeHttpError(400, 'INVALID_NAME', 'API 密钥名称不能超过 64 位');
    }

    const normalizedPermissions = normalizeApiKeyPermissions(permissions, {
        strict: true,
        allowedSubNames,
        allowedLinkIds,
    });
    const normalizedExpiresAt = normalizeExpiresAt(expiresAt);
    const normalizedWriteLimit = normalizeApiKeyRateLimit(
        writeRateLimitPerHour !== undefined
            ? writeRateLimitPerHour
            : rateLimitPerHour,
        {
            strict: true,
            defaultLimit: DEFAULT_API_KEY_WRITE_RATE_LIMIT_PER_HOUR,
            maxLimit: MAX_API_KEY_WRITE_RATE_LIMIT_PER_HOUR,
            label: '写接口限流阈值',
        },
    );
    const normalizedReadLimit = normalizeApiKeyRateLimit(readRateLimitPerHour, {
        strict: true,
        defaultLimit: DEFAULT_API_KEY_READ_RATE_LIMIT_PER_HOUR,
        maxLimit: MAX_API_KEY_READ_RATE_LIMIT_PER_HOUR,
        label: '读接口限流阈值',
    });
    const normalizedAllowedIps = normalizeApiKeyAllowedIps(allowedIps, {
        strict: true,
    });
    const { secret, keyHash, keyPrefix, keyLast4 } = generateApiKeySecret();
    const now = Date.now();

    const record = {
        id: createRandomId('key'),
        userId,
        name: cleanName,
        keyHash,
        keyPrefix,
        keyLast4,
        permissions: normalizedPermissions,
        writeRateLimitPerHour: normalizedWriteLimit,
        readRateLimitPerHour: normalizedReadLimit,
        rateLimitPerHour: normalizedWriteLimit,
        allowedIps: normalizedAllowedIps,
        enabled: true,
        expiresAt: normalizedExpiresAt,
        useCount: 0,
        lastUsedAt: null,
        createdAt: now,
        updatedAt: now,
    };

    auth.apiKeys.unshift(record);
    persistAuthData(auth);
    return { ...sanitizeApiKey(record), secret };
}

export function updateApiKey(
    userId,
    keyId,
    patch = {},
    { allowedSubNames = null, allowedLinkIds = null } = {},
) {
    const auth = loadAuthData();
    const record = auth.apiKeys.find(
        (item) => item.id === keyId && item.userId === userId,
    );
    if (!record) {
        throw makeHttpError(404, 'API_KEY_NOT_FOUND', 'API 密钥不存在');
    }

    if (patch.name !== undefined) {
        const cleanName = String(patch.name || '').trim();
        if (!cleanName) {
            throw makeHttpError(400, 'INVALID_NAME', 'API 密钥名称不能为空');
        }
        if (cleanName.length > 64) {
            throw makeHttpError(
                400,
                'INVALID_NAME',
                'API 密钥名称不能超过 64 位',
            );
        }
        record.name = cleanName;
    }

    if (patch.permissions !== undefined) {
        record.permissions = normalizeApiKeyPermissions(patch.permissions, {
            strict: true,
            allowedSubNames,
            allowedLinkIds,
        });
    }

    if (typeof patch.enabled === 'boolean') {
        record.enabled = patch.enabled;
    }

    if (patch.expiresAt !== undefined) {
        record.expiresAt = normalizeExpiresAt(patch.expiresAt);
    }

    if (
        patch.writeRateLimitPerHour !== undefined ||
        patch.rateLimitPerHour !== undefined
    ) {
        const nextWriteLimit = normalizeApiKeyRateLimit(
            patch.writeRateLimitPerHour !== undefined
                ? patch.writeRateLimitPerHour
                : patch.rateLimitPerHour,
            {
                strict: true,
                defaultLimit: DEFAULT_API_KEY_WRITE_RATE_LIMIT_PER_HOUR,
                maxLimit: MAX_API_KEY_WRITE_RATE_LIMIT_PER_HOUR,
                label: '写接口限流阈值',
            },
        );
        record.writeRateLimitPerHour = nextWriteLimit;
        record.rateLimitPerHour = nextWriteLimit;
    }

    if (patch.readRateLimitPerHour !== undefined) {
        record.readRateLimitPerHour = normalizeApiKeyRateLimit(
            patch.readRateLimitPerHour,
            {
                strict: true,
                defaultLimit: DEFAULT_API_KEY_READ_RATE_LIMIT_PER_HOUR,
                maxLimit: MAX_API_KEY_READ_RATE_LIMIT_PER_HOUR,
                label: '读接口限流阈值',
            },
        );
    }

    if (patch.allowedIps !== undefined) {
        record.allowedIps = normalizeApiKeyAllowedIps(patch.allowedIps, {
            strict: true,
        });
    }

    let rotatedSecret = null;
    if (patch.rotateKey) {
        const nextSecret = generateApiKeySecret();
        rotatedSecret = nextSecret.secret;
        record.keyHash = nextSecret.keyHash;
        record.keyPrefix = nextSecret.keyPrefix;
        record.keyLast4 = nextSecret.keyLast4;
    }

    record.updatedAt = Date.now();
    persistAuthData(auth);
    const sanitized = sanitizeApiKey(record);
    return rotatedSecret ? { ...sanitized, secret: rotatedSecret } : sanitized;
}

export function deleteApiKey(userId, keyId) {
    const auth = loadAuthData();
    const index = auth.apiKeys.findIndex(
        (item) => item.id === keyId && item.userId === userId,
    );
    if (index === -1) {
        throw makeHttpError(404, 'API_KEY_NOT_FOUND', 'API 密钥不存在');
    }
    const [removed] = auth.apiKeys.splice(index, 1);
    persistAuthData(auth);
    return sanitizeApiKey(removed);
}

export function verifyApiKeyTokenDetailed(rawToken, { recordUsage = false } = {}) {
    if (typeof rawToken !== 'string') {
        return { ok: false, reason: 'not_found', user: null, apiKey: null };
    }
    const trimmed = rawToken.trim();
    if (!trimmed || !trimmed.startsWith(API_KEY_PREFIX)) {
        return { ok: false, reason: 'not_found', user: null, apiKey: null };
    }

    const candidateHash = hashApiKeySecret(trimmed);
    const auth = loadAuthData();
    let matched = null;
    for (const item of auth.apiKeys) {
        if (safeTokenEqual(item.keyHash, candidateHash)) {
            matched = item;
            break;
        }
    }
    if (!matched) {
        return { ok: false, reason: 'not_found', user: null, apiKey: null };
    }

    const owner = auth.users.find((user) => user.id === matched.userId) || null;
    if (matched.enabled === false) {
        return {
            ok: false,
            reason: 'disabled',
            user: owner ? sanitizeUser(owner) : null,
            apiKey: sanitizeApiKey(matched),
        };
    }
    if (matched.expiresAt != null && Date.now() > matched.expiresAt) {
        return {
            ok: false,
            reason: 'expired',
            user: owner ? sanitizeUser(owner) : null,
            apiKey: sanitizeApiKey(matched),
        };
    }
    if (!owner || owner.disabled) {
        return {
            ok: false,
            reason: 'owner_disabled',
            user: owner ? sanitizeUser(owner) : null,
            apiKey: sanitizeApiKey(matched),
        };
    }

    if (recordUsage) {
        matched.useCount = Number(matched.useCount || 0) + 1;
        matched.lastUsedAt = Date.now();
        persistAuthData(auth);
    }

    return {
        ok: true,
        user: sanitizeUser(owner),
        apiKey: sanitizeApiKey(matched),
    };
}

export function recordApiKeyUsage(keyId) {
    if (!keyId) return;
    const auth = loadAuthData();
    const matched = auth.apiKeys.find((item) => item.id === keyId);
    if (!matched) return;
    matched.useCount = Number(matched.useCount || 0) + 1;
    matched.lastUsedAt = Date.now();
    persistAuthData(auth);
}

export function verifyApiKeyToken(rawToken, { recordUsage = true } = {}) {
    const result = verifyApiKeyTokenDetailed(rawToken, { recordUsage });
    if (!result.ok) return null;
    return {
        user: result.user,
        apiKey: result.apiKey,
    };
}

export function canApiKeyAccessSubsList(apiKey) {
    const scope = apiKey?.permissions?.subs;
    if (!scope || scope.mode === 'none') return false;
    if (!Array.isArray(scope.actions) || !scope.actions.includes('read')) {
        return false;
    }
    if (scope.mode === 'all') return true;
    return (
        scope.mode === 'selected' &&
        Array.isArray(scope.names) &&
        scope.names.length > 0
    );
}

export function canApiKeyAccessSub(apiKey, subName, action) {
    const scope = apiKey?.permissions?.subs;
    if (!scope || scope.mode === 'none') return false;
    if (!Array.isArray(scope.actions) || !scope.actions.includes(action)) {
        return false;
    }
    if (action === 'create') {
        return scope.mode === 'all';
    }
    if (scope.mode === 'all') return true;
    if (scope.mode === 'selected') {
        return (
            typeof subName === 'string' &&
            Boolean(subName) &&
            Array.isArray(scope.names) &&
            scope.names.includes(subName)
        );
    }
    return false;
}

export function filterSubsForApiKey(apiKey, subsList) {
    const list = Array.isArray(subsList) ? subsList : [];
    const scope = apiKey?.permissions?.subs;
    if (!scope || scope.mode === 'none') return [];
    if (scope.mode === 'all') return list;
    const allowed = new Set(Array.isArray(scope.names) ? scope.names : []);
    return list.filter((sub) => sub?.name && allowed.has(sub.name));
}

export function canApiKeyAccessLinksList(apiKey) {
    const scope = apiKey?.permissions?.links;
    if (!scope || scope.mode === 'none') return false;
    if (!Array.isArray(scope.actions) || !scope.actions.includes('read')) {
        return false;
    }
    if (scope.mode === 'all') return true;
    return (
        scope.mode === 'selected' &&
        Array.isArray(scope.ids) &&
        scope.ids.length > 0
    );
}

export function canApiKeyAccessLink(apiKey, linkId, action) {
    const scope = apiKey?.permissions?.links;
    if (!scope || scope.mode === 'none') return false;
    if (!Array.isArray(scope.actions) || !scope.actions.includes(action)) {
        return false;
    }
    if (action === 'create') {
        return scope.mode === 'all';
    }
    if (scope.mode === 'all') return true;
    if (scope.mode === 'selected') {
        return (
            typeof linkId === 'string' &&
            Boolean(linkId) &&
            Array.isArray(scope.ids) &&
            scope.ids.includes(linkId)
        );
    }
    return false;
}

export function filterLinksForApiKey(apiKey, linksList) {
    const list = Array.isArray(linksList) ? linksList : [];
    const scope = apiKey?.permissions?.links;
    if (!scope || scope.mode === 'none') return [];
    if (scope.mode === 'all') return list;
    const allowed = new Set(Array.isArray(scope.ids) ? scope.ids : []);
    return list.filter((link) => link?.id && allowed.has(link.id));
}

export function renameSubInApiKeys(userId, oldSubName, newSubName) {
    if (
        !userId ||
        typeof oldSubName !== 'string' ||
        typeof newSubName !== 'string' ||
        !oldSubName ||
        !newSubName ||
        oldSubName === newSubName
    ) {
        return;
    }
    const auth = loadAuthData();
    let changed = false;
    for (const apiKey of auth.apiKeys) {
        if (apiKey.userId !== userId) continue;
        const subScope = apiKey.permissions?.subs;
        if (!subScope || !Array.isArray(subScope.names)) continue;
        let listChanged = false;
        const nextNames = subScope.names.map((name) => {
            if (name === oldSubName) {
                listChanged = true;
                return newSubName;
            }
            return name;
        });
        if (listChanged) {
            subScope.names = normalizeNodeKeyList(nextNames);
            apiKey.updatedAt = Date.now();
            changed = true;
        }
    }
    if (changed) {
        persistAuthData(auth);
    }
}

export function removeSubFromApiKeys(userId, subName) {
    if (!userId || typeof subName !== 'string' || !subName) {
        return;
    }
    const auth = loadAuthData();
    let changed = false;
    for (const apiKey of auth.apiKeys) {
        if (apiKey.userId !== userId) continue;
        const subScope = apiKey.permissions?.subs;
        if (!subScope || !Array.isArray(subScope.names)) continue;
        const nextNames = subScope.names.filter((name) => name !== subName);
        if (nextNames.length !== subScope.names.length) {
            subScope.names = nextNames;
            apiKey.updatedAt = Date.now();
            changed = true;
        }
    }
    if (changed) {
        persistAuthData(auth);
    }
}
