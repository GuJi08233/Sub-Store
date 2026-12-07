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

export const SESSION_COOKIE_NAME = 'sub_store_session';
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
    const oldPrefix = `${oldSubName}::`;
    const newPrefix = `${newSubName}::`;
    let changed = false;

    for (const link of auth.customLinks) {
        if (link.userId !== userId) continue;

        if (Array.isArray(link.selectedNodes)) {
            let listChanged = false;
            const nextSelected = link.selectedNodes.map((key) => {
                if (typeof key === 'string' && key.startsWith(oldPrefix)) {
                    listChanged = true;
                    return `${newPrefix}${key.slice(oldPrefix.length)}`;
                }
                return key;
            });
            if (listChanged) {
                link.selectedNodes = normalizeNodeKeyList(nextSelected);
                changed = true;
            }
        }

        if (Array.isArray(link.excludedNodes)) {
            let listChanged = false;
            const nextExcluded = link.excludedNodes.map((key) => {
                if (typeof key === 'string' && key.startsWith(oldPrefix)) {
                    listChanged = true;
                    return `${newPrefix}${key.slice(oldPrefix.length)}`;
                }
                return key;
            });
            if (listChanged) {
                link.excludedNodes = normalizeNodeKeyList(nextExcluded);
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
