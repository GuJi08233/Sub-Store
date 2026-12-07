import { Base64 } from 'js-base64';
import getAsyncHooks from '@/runtime/async-hooks';
import getFs from '@/runtime/fs';
import getPath from '@/runtime/path';
import {
    ARCHIVES_KEY,
    ARTIFACTS_KEY,
    COLLECTIONS_KEY,
    FILES_KEY,
    MODULES_KEY,
    RULES_KEY,
    SCHEMA_VERSION_KEY,
    SETTINGS_KEY,
    SUBS_KEY,
    TOKENS_KEY,
} from '@/constants';

const ARRAY_KEYS = [
    SUBS_KEY,
    COLLECTIONS_KEY,
    FILES_KEY,
    MODULES_KEY,
    ARTIFACTS_KEY,
    RULES_KEY,
    TOKENS_KEY,
    ARCHIVES_KEY,
];

const USER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

let userContextStorage = null;
let userContextStorageInitialized = false;
const userContexts = new Map();

function getUserContextStorage() {
    if (!userContextStorageInitialized) {
        userContextStorageInitialized = true;
        const asyncHooks = getAsyncHooks();
        userContextStorage = asyncHooks
            ? new asyncHooks.AsyncLocalStorage()
            : null;
    }
    return userContextStorage;
}

function isPlainObject(obj) {
    return (
        obj !== null &&
        typeof obj === 'object' &&
        !Array.isArray(obj) &&
        [null, Object.prototype].includes(Object.getPrototypeOf(obj))
    );
}

export function getDataBasePath() {
    try {
        return eval('process.env.SUB_STORE_DATA_BASE_PATH') || '.';
    } catch {
        return '.';
    }
}

export function createDefaultUserCache() {
    return {
        [SCHEMA_VERSION_KEY]: '2.0',
        [SETTINGS_KEY]: {},
        [SUBS_KEY]: [],
        [COLLECTIONS_KEY]: [],
        [FILES_KEY]: [],
        [MODULES_KEY]: [],
        [ARTIFACTS_KEY]: [],
        [RULES_KEY]: [],
        [TOKENS_KEY]: [],
        [ARCHIVES_KEY]: [],
    };
}

export function ensureUserCacheShape(rawCache) {
    const cache = isPlainObject(rawCache) ? { ...rawCache } : {};
    cache[SCHEMA_VERSION_KEY] = '2.0';
    if (!isPlainObject(cache[SETTINGS_KEY])) {
        cache[SETTINGS_KEY] = {};
    }
    for (const key of ARRAY_KEYS) {
        const value = cache[key];
        if (Array.isArray(value)) {
            continue;
        }
        if (isPlainObject(value)) {
            cache[key] = Object.values(value);
        } else {
            cache[key] = [];
        }
    }
    return cache;
}

export function writeFileAtomic(filePath, content, options = {}) {
    const fs = getFs();
    const path = getPath();
    if (!fs || !path) return;

    const { mode } = options || {};
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
        .toString(36)
        .slice(2, 8)}.tmp`;
    const writeOpts = mode ? { encoding: 'utf-8', mode } : 'utf-8';
    fs.writeFileSync(tmpPath, content, writeOpts);
    if (mode) {
        try {
            fs.chmodSync(tmpPath, mode);
        } catch {
            // ignore chmod failure on platforms that do not support POSIX modes
        }
    }
    try {
        fs.renameSync(tmpPath, filePath);
    } catch {
        try {
            fs.writeFileSync(filePath, content, writeOpts);
            if (mode) {
                try {
                    fs.chmodSync(filePath, mode);
                } catch {
                    // ignore chmod failure
                }
            }
        } finally {
            try {
                if (fs.existsSync(tmpPath)) {
                    fs.unlinkSync(tmpPath);
                }
            } catch {
                // ignore cleanup error
            }
        }
    }
}

function validateUserId(userId) {
    if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) {
        throw new Error(`Invalid userId: ${userId}`);
    }
    return userId;
}

function getUserDir(userId) {
    const path = getPath();
    validateUserId(userId);
    return path.join(getDataBasePath(), 'users', userId);
}

function loadJsonObjectWithBackup(filePath) {
    const fs = getFs();
    if (!fs || !fs.existsSync(filePath)) {
        return null;
    }

    const raw = fs.readFileSync(filePath, 'utf-8');
    try {
        const parsed = JSON.parse(raw);
        if (isPlainObject(parsed)) {
            return parsed;
        }
    } catch {
        try {
            const decoded = Base64.decode(raw);
            const parsed = JSON.parse(decoded);
            if (isPlainObject(parsed)) {
                return parsed;
            }
        } catch {
            // fall through to backup
        }
    }

    const backupPath = `${filePath}.${Date.now()}.bak`;
    try {
        fs.copyFileSync(filePath, backupPath);
    } catch {
        // ignore backup error
    }
    return null;
}

export function seedUserStoreFromLegacyIfPresent(userId) {
    const fs = getFs();
    const path = getPath();
    if (!fs || !path) return false;

    const userDir = getUserDir(userId);
    const userStorePath = path.join(userDir, 'sub-store.json');
    if (fs.existsSync(userStorePath)) {
        return false;
    }

    const basePath = getDataBasePath();
    const legacyStorePath = path.join(basePath, 'sub-store.json');
    const legacyData = loadJsonObjectWithBackup(legacyStorePath);
    if (!legacyData) {
        return false;
    }

    const hasLegacyContent = [
        SUBS_KEY,
        COLLECTIONS_KEY,
        FILES_KEY,
        ARTIFACTS_KEY,
        MODULES_KEY,
    ].some((key) => {
        const val = legacyData[key];
        if (Array.isArray(val)) return val.length > 0;
        if (isPlainObject(val)) return Object.keys(val).length > 0;
        return false;
    });

    if (!hasLegacyContent) {
        return false;
    }

    const normalizedCache = ensureUserCacheShape(legacyData);
    const legacyRootPath = path.join(basePath, 'root.json');
    const legacyRoot = loadJsonObjectWithBackup(legacyRootPath) || {};

    fs.mkdirSync(userDir, { recursive: true });
    writeFileAtomic(userStorePath, JSON.stringify(normalizedCache, null, 2));
    writeFileAtomic(
        path.join(userDir, 'root.json'),
        JSON.stringify(legacyRoot, null, 2),
    );
    userContexts.delete(userId);
    return true;
}

export function getOrCreateUserContext(userId) {
    validateUserId(userId);
    const basePath = getDataBasePath();
    const path = getPath();
    const fs = getFs();
    const expectedDir = path
        ? path.join(basePath, 'users', userId)
        : `users/${userId}`;

    const existing = userContexts.get(userId);
    if (existing && existing.baseDir === expectedDir) {
        return existing;
    }

    let cache = createDefaultUserCache();
    let root = {};

    if (fs && path) {
        fs.mkdirSync(expectedDir, { recursive: true });
        const storePath = path.join(expectedDir, 'sub-store.json');
        const rootPath = path.join(expectedDir, 'root.json');

        const loadedCache = loadJsonObjectWithBackup(storePath);
        if (loadedCache) {
            cache = ensureUserCacheShape(loadedCache);
        } else {
            writeFileAtomic(storePath, JSON.stringify(cache, null, 2));
        }

        const loadedRoot = loadJsonObjectWithBackup(rootPath);
        if (loadedRoot) {
            root = loadedRoot;
        } else {
            writeFileAtomic(rootPath, JSON.stringify(root, null, 2));
        }
    }

    const ctx = {
        userId,
        baseDir: expectedDir,
        cache,
        root,
        caches: {},
        logsMaxCountCache: null,
    };
    userContexts.set(userId, ctx);
    return ctx;
}

export function persistUserContext(ctx) {
    if (!ctx || !ctx.baseDir) return;
    const path = getPath();
    if (!path) return;

    writeFileAtomic(
        path.join(ctx.baseDir, 'sub-store.json'),
        JSON.stringify(ctx.cache || {}, null, 2),
    );
    writeFileAtomic(
        path.join(ctx.baseDir, 'root.json'),
        JSON.stringify(ctx.root || {}, null, 2),
    );
}

export function getCurrentUserContext() {
    const storage = getUserContextStorage();
    if (!storage) return null;
    return storage.getStore() || null;
}

export function runWithUserContext(userId, fn) {
    const ctx = getOrCreateUserContext(userId);
    const storage = getUserContextStorage();
    if (!storage) {
        return fn();
    }
    return storage.run(ctx, fn);
}

export function deleteUserStorage(userId) {
    validateUserId(userId);
    userContexts.delete(userId);
    const fs = getFs();
    if (!fs) return;
    const userDir = getUserDir(userId);
    if (fs.existsSync(userDir)) {
        fs.rmSync(userDir, { recursive: true, force: true });
    }
}

export function getUserDataStats(userId) {
    const ctx = getOrCreateUserContext(userId);
    const cache = ctx.cache || {};
    return {
        subs: Array.isArray(cache[SUBS_KEY]) ? cache[SUBS_KEY].length : 0,
        collections: Array.isArray(cache[COLLECTIONS_KEY])
            ? cache[COLLECTIONS_KEY].length
            : 0,
        files: Array.isArray(cache[FILES_KEY]) ? cache[FILES_KEY].length : 0,
        artifacts: Array.isArray(cache[ARTIFACTS_KEY])
            ? cache[ARTIFACTS_KEY].length
            : 0,
    };
}

export function resetUserStoreCache() {
    userContexts.clear();
}
