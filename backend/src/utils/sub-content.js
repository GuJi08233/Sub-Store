import { Buffer } from 'buffer';
import getCrypto from '@/runtime/crypto';
import getFs from '@/runtime/fs';
import getPath from '@/runtime/path';
import YAML from '@/utils/yaml';
import { ProxyUtils } from '@/core/proxy-utils';
import { parseLocalNodeEntries } from '@/utils/local-nodes';
import { getDataBasePath, writeFileAtomic } from '@/utils/user-store';

export const MAX_SUB_NODES = 5000;
export const MAX_SUB_SNAPSHOTS = 3;

function makeContentError(statusCode, code, message, extra = {}) {
    const err = new Error(message);
    err.statusCode = statusCode;
    err.code = code;
    Object.assign(err, extra);
    return err;
}

function isPlainObject(value) {
    return (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
    );
}

function isValidPort(port) {
    if (typeof port === 'boolean' || port === null || port === undefined) {
        return false;
    }
    if (typeof port === 'number') {
        return Number.isInteger(port) && port >= 1 && port <= 65535;
    }
    if (typeof port === 'string') {
        const trimmed = port.trim();
        if (!/^\d+$/.test(trimmed)) return false;
        const num = Number(trimmed);
        return Number.isInteger(num) && num >= 1 && num <= 65535;
    }
    return false;
}

function validateProxyRequiredFields(proxy, label = '节点') {
    if (!isPlainObject(proxy)) {
        throw makeContentError(400, 'INVALID_NODE', `${label}必须是对象`);
    }
    const name = typeof proxy.name === 'string' ? proxy.name.trim() : '';
    if (!name) {
        throw makeContentError(400, 'INVALID_NODE', `${label}缺少有效的 name 字段`);
    }
    const type = typeof proxy.type === 'string' ? proxy.type.trim() : '';
    if (!type || type.toLowerCase() === 'unknown') {
        throw makeContentError(400, 'INVALID_NODE', `${label} (${name}) 缺少有效的 type 字段`);
    }
    const server = typeof proxy.server === 'string' ? proxy.server.trim() : '';
    if (!server) {
        throw makeContentError(400, 'INVALID_NODE', `${label} (${name}) 缺少有效的 server 字段`);
    }
    if (!isValidPort(proxy.port)) {
        throw makeContentError(
            400,
            'INVALID_NODE',
            `${label} (${name}) 的 port 必须是 1-65535 的整数`,
        );
    }
    return {
        name,
        type,
        server,
        port: Number(proxy.port),
    };
}

export function computeContentHash(content) {
    const crypto = getCrypto();
    return crypto
        .createHash('sha256')
        .update(String(content ?? ''), 'utf8')
        .digest('hex');
}

export function computeContentLength(content) {
    return Buffer.byteLength(String(content ?? ''), 'utf8');
}

export function formatEtag(hash) {
    return `"${String(hash || '')}"`;
}

export function matchesIfMatchHeader(ifMatchHeader, currentHash) {
    if (ifMatchHeader === undefined || ifMatchHeader === null) return true;
    const raw = String(ifMatchHeader).trim();
    if (!raw) return true;
    const expected = String(currentHash || '').toLowerCase();
    const parts = raw
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
    if (parts.length === 0) return true;
    for (const part of parts) {
        if (part === '*') return true;
        let normalized = part;
        if (/^W\//i.test(normalized)) {
            normalized = normalized.slice(2).trim();
        }
        if (
            normalized.length >= 2 &&
            normalized.startsWith('"') &&
            normalized.endsWith('"')
        ) {
            normalized = normalized.slice(1, -1);
        }
        if (normalized.toLowerCase() === expected) {
            return true;
        }
    }
    return false;
}

function tryParseClashYamlDoc(rawContent) {
    if (typeof rawContent !== 'string' || !rawContent.trim()) {
        return null;
    }
    try {
        const doc = YAML.safeLoad(rawContent);
        if (isPlainObject(doc) && Array.isArray(doc.proxies)) {
            return doc;
        }
    } catch {
        return null;
    }
    return null;
}

export function countSubscriptionNodes(content) {
    const raw = String(content ?? '');
    if (!raw.trim()) return 0;
    const doc = tryParseClashYamlDoc(raw);
    if (doc) return doc.proxies.length;
    try {
        return parseLocalNodeEntries(raw).items.length;
    } catch {
        return 0;
    }
}

export function extractRemoteUrlMeta(rawUrl) {
    const trimmed = String(rawUrl ?? '').trim();
    const urlHash = computeContentHash(trimmed);
    const firstLine = trimmed
        .split(/[\r\n]+/)
        .map((line) => line.trim())
        .filter(Boolean)[0];
    let host = '';
    if (firstLine) {
        try {
            const cleaned = firstLine.split('#')[0].trim();
            const parsed = new URL(cleaned);
            host = parsed.host || '';
        } catch {
            host = '';
        }
    }
    return { host, urlHash };
}

export function validateRemoteSubUrl(rawUrl) {
    if (typeof rawUrl !== 'string') {
        throw makeContentError(400, 'INVALID_URL', 'url 必须是字符串');
    }
    const lines = rawUrl
        .split(/[\r\n]+/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (lines.length === 0) {
        throw makeContentError(400, 'INVALID_URL', '远程订阅 url 不能为空');
    }
    for (let i = 0; i < lines.length; i++) {
        const clean = lines[i].split('#')[0].trim();
        let parsed;
        try {
            parsed = new URL(clean);
        } catch {
            throw makeContentError(
                400,
                'INVALID_URL',
                `第 ${i + 1} 行订阅链接格式无效`,
            );
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw makeContentError(
                400,
                'INVALID_URL',
                `第 ${i + 1} 行订阅链接仅支持 http:// 或 https://`,
            );
        }
    }
    return extractRemoteUrlMeta(rawUrl);
}

export function computeSubStateHash(sub) {
    if (sub?.source === 'local') {
        return computeContentHash(sub?.content ?? '');
    }
    return extractRemoteUrlMeta(sub?.url ?? '').urlHash;
}

export function buildApiKeySubSummary(sub) {
    if (sub?.source === 'local') {
        const content = typeof sub?.content === 'string' ? sub.content : '';
        const contentHash = computeContentHash(content);
        const contentLength = computeContentLength(content);
        const nodeCount = countSubscriptionNodes(content);
        return {
            name: sub?.name || '',
            displayName: sub?.displayName || '',
            source: 'local',
            process: Array.isArray(sub?.process) ? sub.process : [],
            updatedAt: sub?.updatedAt ?? null,
            contentLength,
            contentHash,
            nodeCount,
        };
    }
    const { host, urlHash } = extractRemoteUrlMeta(sub?.url ?? '');
    return {
        name: sub?.name || '',
        displayName: sub?.displayName || '',
        source: sub?.source || 'remote',
        process: Array.isArray(sub?.process) ? sub.process : [],
        updatedAt: sub?.updatedAt ?? null,
        host,
        urlHash,
    };
}

export function validateClashYamlContent(rawContent) {
    if (typeof rawContent !== 'string') {
        throw makeContentError(
            400,
            'INVALID_CONTENT',
            'content 必须是 Clash proxies YAML 字符串',
        );
    }
    if (!rawContent.trim()) {
        throw makeContentError(
            400,
            'INVALID_CONTENT',
            'content 不能为空',
        );
    }

    let doc;
    try {
        doc = YAML.safeLoad(rawContent);
    } catch (err) {
        throw makeContentError(
            400,
            'INVALID_CONTENT',
            `YAML 解析失败: ${err?.message ?? err}`,
        );
    }

    if (!isPlainObject(doc) || !Array.isArray(doc.proxies)) {
        throw makeContentError(
            400,
            'INVALID_CONTENT',
            'YAML 顶层必须包含 proxies 数组',
        );
    }

    const count = doc.proxies.length;
    if (count < 1 || count > MAX_SUB_NODES) {
        throw makeContentError(
            400,
            'INVALID_CONTENT',
            `proxies 节点数量必须在 1-${MAX_SUB_NODES} 之间（当前 ${count} 个）`,
        );
    }

    for (let i = 0; i < count; i++) {
        validateProxyRequiredFields(doc.proxies[i], `proxies[${i}]`);
    }

    return {
        doc,
        proxies: doc.proxies,
        nodeCount: count,
        contentHash: computeContentHash(rawContent),
        contentLength: computeContentLength(rawContent),
    };
}

/* -------------------- Per-Subscription Content Snapshots -------------------- */

function getSnapshotFilePath(userId, subName) {
    const crypto = getCrypto();
    const path = getPath();
    const hash = crypto
        .createHash('sha256')
        .update(String(subName || ''), 'utf8')
        .digest('hex')
        .slice(0, 16);
    const dir = path.join(getDataBasePath(), 'users', userId, 'snapshots');
    return path.join(dir, `${hash}.json`);
}

function loadSnapshotFile(userId, subName) {
    const fs = getFs();
    const filePath = getSnapshotFilePath(userId, subName);
    if (!fs || !fs.existsSync(filePath)) {
        return { subName, items: [] };
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        if (isPlainObject(parsed) && Array.isArray(parsed.items)) {
            return {
                subName: parsed.subName || subName,
                items: parsed.items,
            };
        }
    } catch {
        // corrupt snapshot file fallback
    }
    return { subName, items: [] };
}

function persistSnapshotFile(userId, subName, data) {
    const filePath = getSnapshotFilePath(userId, subName);
    writeFileAtomic(filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
}

function sanitizeSnapshotMeta(snap) {
    if (!snap) return null;
    const { content, ...meta } = snap;
    return meta;
}

export function saveSubSnapshot(
    userId,
    subName,
    oldContent,
    { source = 'unknown', actor = '' } = {},
) {
    if (!userId || !subName) return null;
    const crypto = getCrypto();
    const text = String(oldContent ?? '');
    const store = loadSnapshotFile(userId, subName);
    const snapshot = {
        id: `snap_${crypto.randomBytes(8).toString('hex')}`,
        createdAt: Date.now(),
        contentHash: computeContentHash(text),
        contentLength: computeContentLength(text),
        nodeCount: countSubscriptionNodes(text),
        source: String(source || 'unknown'),
        actor: String(actor || ''),
        content: text,
    };
    const nextItems = [snapshot, ...store.items].slice(0, MAX_SUB_SNAPSHOTS);
    persistSnapshotFile(userId, subName, {
        subName,
        items: nextItems,
    });
    return sanitizeSnapshotMeta(snapshot);
}

export function listSubSnapshots(userId, subName) {
    if (!userId || !subName) return [];
    const store = loadSnapshotFile(userId, subName);
    return store.items.map((item) => sanitizeSnapshotMeta(item));
}

export function getSubSnapshotById(userId, subName, snapshotId) {
    if (!userId || !subName || !snapshotId) return null;
    const store = loadSnapshotFile(userId, subName);
    return store.items.find((item) => item.id === snapshotId) || null;
}

export function renameSubSnapshots(userId, oldSubName, newSubName) {
    if (!userId || !oldSubName || !newSubName || oldSubName === newSubName) {
        return;
    }
    const fs = getFs();
    const oldPath = getSnapshotFilePath(userId, oldSubName);
    if (!fs || !fs.existsSync(oldPath)) return;
    const data = loadSnapshotFile(userId, oldSubName);
    persistSnapshotFile(userId, newSubName, {
        subName: newSubName,
        items: data.items,
    });
    try {
        fs.unlinkSync(oldPath);
    } catch {
        // ignore cleanup error
    }
}

export function deleteSubSnapshots(userId, subName) {
    if (!userId || !subName) return;
    const fs = getFs();
    const filePath = getSnapshotFilePath(userId, subName);
    if (!fs || !fs.existsSync(filePath)) return;
    try {
        fs.unlinkSync(filePath);
    } catch {
        // ignore cleanup error
    }
}

/* -------------------- Incremental Local Node Operations -------------------- */

function parseSingleEntryWithLocalParser(rawEntry, index) {
    const label = `nodes[${index}]`;
    if (isPlainObject(rawEntry)) {
        const meta = validateProxyRequiredFields(rawEntry, label);
        const yamlWrapped = YAML.safeDump({ proxies: [rawEntry] }, { lineWidth: 0 });
        const parsed = parseLocalNodeEntries(yamlWrapped, { includeProxy: true });
        if (parsed.invalidLines.length > 0 || parsed.items.length === 0) {
            throw makeContentError(
                400,
                'INVALID_NODE',
                `${label} (${meta.name}) 无法解析为有效节点`,
            );
        }
        return parsed.items.map((item) => {
            validateProxyRequiredFields(item.proxy, label);
            return {
                name: String(item.proxy.name).trim(),
                raw: JSON.stringify(rawEntry),
                proxy: item.proxy,
                clashProxy: rawEntry,
            };
        });
    }

    if (typeof rawEntry !== 'string') {
        throw makeContentError(
            400,
            'INVALID_NODE',
            `${label} 必须是 URI/YAML 字符串或节点对象`,
        );
    }

    const trimmed = rawEntry.trim();
    if (!trimmed) {
        throw makeContentError(400, 'INVALID_NODE', `${label} 不能为空`);
    }

    let parsed = parseLocalNodeEntries(trimmed, { includeProxy: true });
    let yamlProxies = null;

    if (parsed.items.length === 0 || parsed.invalidLines.length > 0) {
        try {
            const yamlVal = YAML.safeLoad(trimmed);
            let wrappedList = null;
            if (isPlainObject(yamlVal) && Array.isArray(yamlVal.proxies)) {
                wrappedList = yamlVal.proxies;
            } else if (Array.isArray(yamlVal)) {
                wrappedList = yamlVal;
            } else if (isPlainObject(yamlVal)) {
                wrappedList = [yamlVal];
            }
            if (wrappedList && wrappedList.length > 0) {
                for (let j = 0; j < wrappedList.length; j++) {
                    validateProxyRequiredFields(
                        wrappedList[j],
                        `${label}[${j}]`,
                    );
                }
                const wrappedYaml = YAML.safeDump(
                    { proxies: wrappedList },
                    { lineWidth: 0 },
                );
                const retryParsed = parseLocalNodeEntries(wrappedYaml, {
                    includeProxy: true,
                });
                if (
                    retryParsed.invalidLines.length === 0 &&
                    retryParsed.items.length > 0
                ) {
                    parsed = retryParsed;
                    yamlProxies = wrappedList;
                }
            }
        } catch (err) {
            if (err?.code === 'INVALID_NODE') {
                throw err;
            }
            // fall through to invalid node error below
        }
    } else {
        try {
            const yamlDoc = YAML.safeLoad(trimmed);
            if (isPlainObject(yamlDoc) && Array.isArray(yamlDoc.proxies)) {
                yamlProxies = yamlDoc.proxies;
            }
        } catch {
            // non-YAML input (URI/Base64/etc.)
        }
    }

    if (parsed.invalidLines.length > 0 || parsed.items.length === 0) {
        throw makeContentError(
            400,
            'INVALID_NODE',
            `${label} 包含无法解析的节点内容`,
        );
    }

    return parsed.items.map((item, idx) => {
        const meta = validateProxyRequiredFields(item.proxy, `${label}[${idx}]`);
        const clashProxy =
            yamlProxies && yamlProxies.length === parsed.items.length
                ? yamlProxies[idx]
                : null;
        if (clashProxy) {
            validateProxyRequiredFields(clashProxy, `${label}[${idx}]`);
        }
        return {
            name: meta.name,
            raw: item.raw,
            proxy: item.proxy,
            clashProxy,
        };
    });
}

function findDuplicateNames(names) {
    const seen = new Set();
    const dupSet = new Set();
    const duplicates = [];
    for (const rawName of names) {
        const nm = String(rawName ?? '').trim();
        if (!nm) continue;
        if (seen.has(nm)) {
            if (!dupSet.has(nm)) {
                dupSet.add(nm);
                duplicates.push(nm);
            }
        } else {
            seen.add(nm);
        }
    }
    return duplicates;
}

export function parseIncrementalNodesBatch(nodesInput) {
    if (!Array.isArray(nodesInput) || nodesInput.length === 0) {
        throw makeContentError(
            400,
            'INVALID_PAYLOAD',
            'nodes 必须是非空数组',
        );
    }
    const results = [];
    for (let i = 0; i < nodesInput.length; i++) {
        const entries = parseSingleEntryWithLocalParser(nodesInput[i], i);
        for (const entry of entries) {
            results.push(entry);
        }
    }
    if (results.length === 0) {
        throw makeContentError(
            400,
            'INVALID_PAYLOAD',
            '未解析出任何有效节点',
        );
    }
    if (results.length > MAX_SUB_NODES) {
        throw makeContentError(
            400,
            'NODE_LIMIT_EXCEEDED',
            `单次提交节点数不能超过 ${MAX_SUB_NODES}`,
        );
    }
    const batchDuplicates = findDuplicateNames(results.map((r) => r.name));
    if (batchDuplicates.length > 0) {
        throw makeContentError(
            400,
            'DUPLICATE_NODE_IN_BATCH',
            `单次请求内存在重名节点: ${batchDuplicates.join(', ')}`,
            { duplicates: batchDuplicates },
        );
    }
    return results;
}

function toClashProxyObject(entry) {
    if (entry.clashProxy && isPlainObject(entry.clashProxy)) {
        return { ...entry.clashProxy, name: entry.name };
    }
    const produced = ProxyUtils.produce([entry.proxy], 'ClashMeta', 'internal');
    if (Array.isArray(produced) && produced.length > 0 && isPlainObject(produced[0])) {
        return { ...produced[0], name: entry.name };
    }
    return { ...entry.proxy, name: entry.name };
}

export function applyIncrementalNodeUpsert(
    existingContent,
    parsedEntries,
    mode = 'upsert',
) {
    if (mode !== 'upsert' && mode !== 'append-only') {
        throw makeContentError(
            400,
            'INVALID_MODE',
            `不支持的增量模式: ${mode}（仅支持 upsert 或 append-only）`,
        );
    }

    const oldText = String(existingContent ?? '');
    const previousContentHash = computeContentHash(oldText);
    const clashDoc = tryParseClashYamlDoc(oldText);

    const added = [];
    const updated = [];
    const skipped = [];

    if (clashDoc) {
        const previousNodeCount = clashDoc.proxies.length;
        const existingDuplicates = findDuplicateNames(
            clashDoc.proxies.map((p) => p?.name),
        );
        if (existingDuplicates.length > 0) {
            throw makeContentError(
                409,
                'EXISTING_DUPLICATE_NODES',
                `现有订阅内容存在重名节点，请先去重或全量替换后再执行增量操作: ${existingDuplicates.join(', ')}`,
                { duplicates: existingDuplicates },
            );
        }
        const nextProxies = clashDoc.proxies.slice();
        const indexByName = new Map();
        for (let i = 0; i < nextProxies.length; i++) {
            const nm = String(nextProxies[i]?.name ?? '').trim();
            if (nm && !indexByName.has(nm)) {
                indexByName.set(nm, i);
            }
        }

        for (const entry of parsedEntries) {
            if (indexByName.has(entry.name)) {
                if (mode === 'append-only') {
                    skipped.push(entry.name);
                } else {
                    const idx = indexByName.get(entry.name);
                    nextProxies[idx] = toClashProxyObject(entry);
                    updated.push(entry.name);
                }
            } else {
                indexByName.set(entry.name, nextProxies.length);
                nextProxies.push(toClashProxyObject(entry));
                added.push(entry.name);
            }
        }

        if (nextProxies.length > MAX_SUB_NODES) {
            throw makeContentError(
                400,
                'NODE_LIMIT_EXCEEDED',
                `节点总数超过上限 ${MAX_SUB_NODES}（操作后为 ${nextProxies.length}）`,
            );
        }

        const nextDoc = { ...clashDoc, proxies: nextProxies };
        const nextContent =
            added.length === 0 && updated.length === 0
                ? oldText
                : YAML.safeDump(nextDoc, { lineWidth: 0 });
        return {
            content: nextContent,
            added,
            updated,
            skipped,
            removed: [],
            notFound: [],
            nodeCount: nextProxies.length,
            previousNodeCount,
            contentHash: computeContentHash(nextContent),
            previousContentHash,
            contentLength: computeContentLength(nextContent),
        };
    }

    // Line / URI mode
    const parsedExisting = parseLocalNodeEntries(oldText);
    const previousNodeCount = parsedExisting.items.length;
    const existingDuplicates = findDuplicateNames(
        parsedExisting.items.map((item) => item.name),
    );
    if (existingDuplicates.length > 0) {
        throw makeContentError(
            409,
            'EXISTING_DUPLICATE_NODES',
            `现有订阅内容存在重名节点，请先去重或全量替换后再执行增量操作: ${existingDuplicates.join(', ')}`,
            { duplicates: existingDuplicates },
        );
    }
    const nextItems = parsedExisting.items.map((item) => ({
        name: String(item.name || '').trim(),
        raw: item.raw,
    }));
    const indexByName = new Map();
    for (let i = 0; i < nextItems.length; i++) {
        if (nextItems[i].name && !indexByName.has(nextItems[i].name)) {
            indexByName.set(nextItems[i].name, i);
        }
    }

    for (const entry of parsedEntries) {
        if (indexByName.has(entry.name)) {
            if (mode === 'append-only') {
                skipped.push(entry.name);
            } else {
                const idx = indexByName.get(entry.name);
                nextItems[idx] = { name: entry.name, raw: entry.raw };
                updated.push(entry.name);
            }
        } else {
            indexByName.set(entry.name, nextItems.length);
            nextItems.push({ name: entry.name, raw: entry.raw });
            added.push(entry.name);
        }
    }

    if (nextItems.length > MAX_SUB_NODES) {
        throw makeContentError(
            400,
            'NODE_LIMIT_EXCEEDED',
            `节点总数超过上限 ${MAX_SUB_NODES}（操作后为 ${nextItems.length}）`,
        );
    }

    const lines = nextItems.map((i) => i.raw);
    for (const inv of parsedExisting.invalidLines) {
        if (inv?.raw) lines.push(inv.raw);
    }
    const nextContent =
        added.length === 0 && updated.length === 0
            ? oldText
            : lines.join('\n');

    return {
        content: nextContent,
        added,
        updated,
        skipped,
        removed: [],
        notFound: [],
        nodeCount: nextItems.length,
        previousNodeCount,
        contentHash: computeContentHash(nextContent),
        previousContentHash,
        contentLength: computeContentLength(nextContent),
    };
}

export function applyIncrementalNodeDelete(existingContent, namesInput) {
    if (!Array.isArray(namesInput) || namesInput.length === 0) {
        throw makeContentError(
            400,
            'INVALID_PAYLOAD',
            'names 必须是非空数组',
        );
    }

    const requested = [];
    const seen = new Set();
    for (let i = 0; i < namesInput.length; i++) {
        if (typeof namesInput[i] !== 'string') {
            throw makeContentError(
                400,
                'INVALID_PAYLOAD',
                `names[${i}] 必须是字符串`,
            );
        }
        const trimmed = namesInput[i].trim();
        if (!trimmed) {
            throw makeContentError(
                400,
                'INVALID_PAYLOAD',
                `names[${i}] 不能为空`,
            );
        }
        if (!seen.has(trimmed)) {
            seen.add(trimmed);
            requested.push(trimmed);
        }
    }

    const oldText = String(existingContent ?? '');
    const previousContentHash = computeContentHash(oldText);
    const clashDoc = tryParseClashYamlDoc(oldText);

    const removed = [];
    const removedSet = new Set();
    const notFound = [];

    if (clashDoc) {
        const previousNodeCount = clashDoc.proxies.length;
        const existingDuplicates = findDuplicateNames(
            clashDoc.proxies.map((p) => p?.name),
        );
        if (existingDuplicates.length > 0) {
            throw makeContentError(
                409,
                'EXISTING_DUPLICATE_NODES',
                `现有订阅内容存在重名节点，请先去重或全量替换后再执行增量操作: ${existingDuplicates.join(', ')}`,
                { duplicates: existingDuplicates },
            );
        }
        const nextProxies = [];
        for (const proxy of clashDoc.proxies) {
            const nm = String(proxy?.name ?? '').trim();
            if (nm && seen.has(nm)) {
                if (!removedSet.has(nm)) {
                    removedSet.add(nm);
                    removed.push(nm);
                }
            } else {
                nextProxies.push(proxy);
            }
        }
        for (const nm of requested) {
            if (!removedSet.has(nm)) {
                notFound.push(nm);
            }
        }

        const nextContent =
            removed.length === 0
                ? oldText
                : YAML.safeDump(
                      { ...clashDoc, proxies: nextProxies },
                      { lineWidth: 0 },
                  );

        return {
            content: nextContent,
            added: [],
            updated: [],
            skipped: [],
            removed,
            notFound,
            nodeCount: nextProxies.length,
            previousNodeCount,
            contentHash: computeContentHash(nextContent),
            previousContentHash,
            contentLength: computeContentLength(nextContent),
        };
    }

    // Line / URI mode
    const parsedExisting = parseLocalNodeEntries(oldText);
    const previousNodeCount = parsedExisting.items.length;
    const existingDuplicates = findDuplicateNames(
        parsedExisting.items.map((item) => item.name),
    );
    if (existingDuplicates.length > 0) {
        throw makeContentError(
            409,
            'EXISTING_DUPLICATE_NODES',
            `现有订阅内容存在重名节点，请先去重或全量替换后再执行增量操作: ${existingDuplicates.join(', ')}`,
            { duplicates: existingDuplicates },
        );
    }
    const nextItems = [];
    for (const item of parsedExisting.items) {
        const nm = String(item.name || '').trim();
        if (nm && seen.has(nm)) {
            if (!removedSet.has(nm)) {
                removedSet.add(nm);
                removed.push(nm);
            }
        } else {
            nextItems.push(item);
        }
    }
    for (const nm of requested) {
        if (!removedSet.has(nm)) {
            notFound.push(nm);
        }
    }

    const lines = nextItems.map((i) => i.raw);
    for (const inv of parsedExisting.invalidLines) {
        if (inv?.raw) lines.push(inv.raw);
    }
    const nextContent = removed.length === 0 ? oldText : lines.join('\n');

    return {
        content: nextContent,
        added: [],
        updated: [],
        skipped: [],
        removed,
        notFound,
        nodeCount: nextItems.length,
        previousNodeCount,
        contentHash: computeContentHash(nextContent),
        previousContentHash,
        contentLength: computeContentLength(nextContent),
    };
}
