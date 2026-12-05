import $ from '@/core/app';
import {
    SCRIPT_RESOURCE_CACHE_KEY,
    DEFAULT_SCRIPT_CACHE_TTL,
    SETTINGS_KEY,
} from '@/constants';
import { getCurrentUserContext } from '@/utils/user-store';

class ResourceCache {
    constructor() {
        if (!$.read(SCRIPT_RESOURCE_CACHE_KEY)) {
            $.write('{}', SCRIPT_RESOURCE_CACHE_KEY);
        }
        try {
            this.resourceCache = JSON.parse($.read(SCRIPT_RESOURCE_CACHE_KEY));
        } catch (e) {
            $.error(
                `解析持久化缓存中的 ${SCRIPT_RESOURCE_CACHE_KEY} 失败, 重置为 {}, 错误: ${
                    e?.message ?? e
                }`,
            );
            this.resourceCache = {};
            $.write('{}', SCRIPT_RESOURCE_CACHE_KEY);
        }
        this._cleanup();
    }

    _getCacheMap() {
        const ctx = getCurrentUserContext();
        if (!ctx) {
            return this.resourceCache;
        }
        if (!ctx.caches[SCRIPT_RESOURCE_CACHE_KEY]) {
            try {
                const raw = $.read(SCRIPT_RESOURCE_CACHE_KEY);
                ctx.caches[SCRIPT_RESOURCE_CACHE_KEY] = raw
                    ? JSON.parse(raw)
                    : {};
            } catch {
                ctx.caches[SCRIPT_RESOURCE_CACHE_KEY] = {};
            }
        }
        return ctx.caches[SCRIPT_RESOURCE_CACHE_KEY];
    }

    _cleanup(prefix, ttl) {
        const cacheMap = this._getCacheMap();
        const resolvedTTL = normalizeTTL(ttl) ?? 0;
        let clear = false;
        const now = Date.now();
        Object.entries(cacheMap).forEach((entry) => {
            const [id, cached] = entry;
            const shouldDelete =
                !cached.time || cached.time < now + resolvedTTL;
            if (shouldDelete && (prefix ? id.startsWith(prefix) : true)) {
                delete cacheMap[id];
                clear = true;
            }
        });
        if (clear) this._persist();
    }

    revokeAll() {
        const ctx = getCurrentUserContext();
        if (ctx) {
            ctx.caches[SCRIPT_RESOURCE_CACHE_KEY] = {};
        } else {
            this.resourceCache = {};
        }
        this._persist();
    }

    _persist() {
        $.write(
            JSON.stringify(this._getCacheMap()),
            SCRIPT_RESOURCE_CACHE_KEY,
        );
    }

    gettime(id) {
        const cacheMap = this._getCacheMap();
        const time = cacheMap[id] && cacheMap[id].time;
        if (time && new Date().getTime() <= time) {
            return cacheMap[id].time;
        }
        return null;
    }

    get(id, ttl, remove) {
        const cacheMap = this._getCacheMap();
        const resolvedTTL = normalizeTTL(ttl) ?? 0;
        const cached = cacheMap[id];
        const time = cached && cached.time;
        if (time) {
            if (Date.now() + resolvedTTL <= time) return cached.data;
            if (remove) {
                delete cacheMap[id];
                this._persist();
            }
        }
        return null;
    }

    set(id, value, ttl) {
        const cacheMap = this._getCacheMap();
        const resolvedTTL = normalizeTTL(ttl) ?? getTTL();
        cacheMap[id] = {
            time: Date.now() + resolvedTTL,
            data: value,
        };
        this._persist();
    }
}

function normalizeTTL(ttl) {
    const value = Number(ttl);
    if (!isFinite(value)) return null;
    if (value > 0) return value;
    return null;
}

function getTTL() {
    const settings = $.read(SETTINGS_KEY) || {};
    let ttl = settings?.scriptCacheTtl;
    if (ttl) {
        ttl = Number(ttl);
        if (isFinite(ttl) && ttl > 0) {
            return ttl * 1000;
        }
    }
    return DEFAULT_SCRIPT_CACHE_TTL;
}

export default new ResourceCache();
