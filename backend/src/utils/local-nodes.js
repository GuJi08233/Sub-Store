import { Base64 } from 'js-base64';
import JSON5 from 'json5';
import YAML from '@/utils/yaml';
import PROXY_PREPROCESSORS from '@/core/proxy-utils/preprocessors';
import { ProxyUtils } from '@/core/proxy-utils';

const FRAGMENT_URI_RE =
    /^(vless|trojan|ss|hy2|hysteria2|hysteria|tuic|socks|socks5|socks5\+tls|http|https|wireguard|wg|anytls|mieru):\/\//i;

const QX_LINE_RE =
    /^(shadowsocks|vmess|trojan|vless|http|socks5|anytls|hysteria2|mieru)\s*=/i;

const SURGE_LOON_LINE_RE = /^([^=\r\n]+?)\s*=\s*([a-zA-Z0-9_-]+\s*,[\s\S]+)$/;

function makeLocalNodeError(statusCode, code, message) {
    const err = new Error(message);
    err.statusCode = statusCode;
    err.code = code;
    return err;
}

function preprocessRawContent(raw) {
    for (const processor of PROXY_PREPROCESSORS) {
        try {
            const match = processor.test(raw);
            if (match) {
                const parsed = processor.parse(raw, false, match);
                return {
                    text: typeof parsed === 'string' ? parsed : raw,
                    preprocessed: true,
                };
            }
        } catch {
            // fall through to next preprocessor
        }
    }
    return { text: raw, preprocessed: false };
}

export function formatParsedNodeItem(rawLine, proxy) {
    return {
        raw: String(rawLine || ''),
        name: String(proxy?.name ?? ''),
        type: String(proxy?.type || 'unknown'),
        server: String(proxy?.server || ''),
        port: proxy?.port ?? '',
        network: String(proxy?.network || ''),
        tls: Boolean(proxy?.tls || proxy?.['reality-opts'] || proxy?.sni),
        udp: Boolean(proxy?.udp),
    };
}

export function parseLocalNodeEntries(rawContent, options = {}) {
    const { includeProxy = false } = options || {};
    const input = String(rawContent ?? '');
    if (!input.trim()) {
        return {
            items: [],
            invalidLines: [],
            preprocessed: false,
        };
    }

    const { text, preprocessed } = preprocessRawContent(input);
    const lines = String(text || '').split(/\r?\n/);
    const items = [];
    const invalidLines = [];

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;

        let parsed = [];
        try {
            parsed = ProxyUtils.parse(line);
        } catch {
            parsed = [];
        }

        if (Array.isArray(parsed) && parsed.length === 1) {
            const item = formatParsedNodeItem(line, parsed[0]);
            if (includeProxy) item.proxy = parsed[0];
            items.push(item);
        } else if (Array.isArray(parsed) && parsed.length > 1) {
            for (const proxy of parsed) {
                const item = formatParsedNodeItem(JSON.stringify(proxy), proxy);
                if (includeProxy) item.proxy = proxy;
                items.push(item);
            }
        } else {
            invalidLines.push({
                raw: line,
                lineNumber: i + 1,
            });
        }
    }

    return {
        items,
        invalidLines,
        preprocessed,
    };
}

function replaceUriFragment(uri, newName) {
    const hashIdx = uri.indexOf('#');
    const base = hashIdx >= 0 ? uri.slice(0, hashIdx) : uri;
    return `${base}#${encodeURIComponent(newName)}`;
}

function renameVmessUri(rawLine, newName) {
    // VLESS-style vmess://uuid@host:port?...#name
    if (/^vmess:\/\/[^/?#]+@/i.test(rawLine)) {
        return replaceUriFragment(rawLine, newName);
    }

    const body = rawLine.slice('vmess://'.length);
    const hashIdx = body.indexOf('#');
    const withoutFragment = hashIdx >= 0 ? body.slice(0, hashIdx) : body;
    const queryIdx = withoutFragment.indexOf('?');
    const basePart =
        queryIdx >= 0 ? withoutFragment.slice(0, queryIdx) : withoutFragment;
    const queryPart = queryIdx >= 0 ? withoutFragment.slice(queryIdx + 1) : '';

    let decoded = '';
    try {
        decoded = Base64.decode(basePart);
    } catch {
        return null;
    }

    // Quantumult VMess format: base64("Name = vmess, ...")
    if (/=\s*vmess/i.test(decoded)) {
        const eqIdx = decoded.indexOf('=');
        if (eqIdx >= 0) {
            const updatedDecoded = `${newName} ${decoded.slice(eqIdx)}`;
            return `vmess://${Base64.encode(updatedDecoded)}`;
        }
        return replaceUriFragment(rawLine, newName);
    }

    // Standard V2rayN JSON format: vmess://base64(json)
    try {
        const obj = JSON.parse(decoded);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            obj.ps = newName;
            return `vmess://${Base64.encode(JSON.stringify(obj))}`;
        }
    } catch {
        // Fall through to Shadowrocket query format
    }

    // Shadowrocket format: vmess://base64(cipher:uuid@server:port)?remarks=...
    if (queryIdx >= 0) {
        const parts = queryPart ? queryPart.split('&').filter(Boolean) : [];
        const nextParts = [];
        let replaced = false;
        for (const pair of parts) {
            const eq = pair.indexOf('=');
            const key = eq >= 0 ? pair.slice(0, eq) : pair;
            if (key === 'remarks' || key === 'remark') {
                if (!replaced) {
                    nextParts.push(`remarks=${encodeURIComponent(newName)}`);
                    replaced = true;
                }
            } else {
                nextParts.push(pair);
            }
        }
        if (!replaced) {
            nextParts.push(`remarks=${encodeURIComponent(newName)}`);
        }
        const rebuilt = `vmess://${basePart}?${nextParts.join('&')}`;
        // Shadowrocket parser splits query values by comma; use #fragment fallback if name contains comma
        return newName.includes(',')
            ? `${rebuilt}#${encodeURIComponent(newName)}`
            : rebuilt;
    }

    return null;
}

function renameSsrUri(rawLine, newName) {
    const encodedBody = rawLine.slice('ssr://'.length).trim();
    let decoded;
    try {
        decoded = Base64.decode(encodedBody);
    } catch {
        return null;
    }

    const qIdx = decoded.indexOf('/?');
    const mainPart = qIdx >= 0 ? decoded.slice(0, qIdx) : decoded;
    const qsPart = qIdx >= 0 ? decoded.slice(qIdx + 2) : '';

    const params = qsPart ? qsPart.split('&').filter(Boolean) : [];
    const encodedName = Base64.encodeURI(newName);
    let replaced = false;
    const nextParams = params.map((item) => {
        const eq = item.indexOf('=');
        const key = eq >= 0 ? item.slice(0, eq) : item;
        if (key === 'remarks') {
            replaced = true;
            return `remarks=${encodedName}`;
        }
        return item;
    });
    if (!replaced) {
        nextParams.push(`remarks=${encodedName}`);
    }
    // URI_SSR parser checks split('&').length > 1 before reading remarks
    if (nextParams.length === 1) {
        nextParams.push('group=');
    }

    return `ssr://${Base64.encodeURI(`${mainPart}/?${nextParams.join('&')}`)}`;
}

function renameClashObjectLine(rawLine, newName) {
    let parsed = null;
    try {
        parsed = JSON5.parse(rawLine);
    } catch {
        try {
            parsed = YAML.parse(rawLine);
        } catch {
            return null;
        }
    }
    if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !parsed.type
    ) {
        return null;
    }
    parsed.name = newName;
    return JSON.stringify(parsed);
}

function renameQxLine(rawLine, newName) {
    if (/(?:^|,)\s*tag\s*=[^,]*/i.test(rawLine)) {
        return rawLine.replace(/((?:^|,)\s*tag\s*=)[^,]*/i, `$1${newName}`);
    }
    return `${rawLine}, tag=${newName}`;
}

function buildRenamedRawCandidate(rawLine, newName) {
    if (/^vmess:\/\//i.test(rawLine)) {
        return renameVmessUri(rawLine, newName);
    }
    if (/^ssr:\/\//i.test(rawLine)) {
        return renameSsrUri(rawLine, newName);
    }
    if (FRAGMENT_URI_RE.test(rawLine)) {
        return replaceUriFragment(rawLine, newName);
    }
    if (QX_LINE_RE.test(rawLine)) {
        return renameQxLine(rawLine, newName);
    }
    const clashCandidate = renameClashObjectLine(rawLine, newName);
    if (clashCandidate) {
        return clashCandidate;
    }
    const surgeMatch = rawLine.match(SURGE_LOON_LINE_RE);
    if (surgeMatch) {
        return `${newName} = ${surgeMatch[2]}`;
    }
    return null;
}

export function renameLocalNodeRaw(rawLine, nextName) {
    const trimmedRaw = String(rawLine ?? '').trim();
    if (!trimmedRaw) {
        throw makeLocalNodeError(400, 'INVALID_NODE_RAW', '原始节点内容不能为空');
    }

    const cleanName = String(nextName ?? '')
        .replace(/[\r\n]+/g, ' ')
        .trim();
    if (!cleanName) {
        throw makeLocalNodeError(400, 'INVALID_NODE_NAME', '节点名称不能为空');
    }
    if (cleanName.length > 200) {
        throw makeLocalNodeError(
            400,
            'INVALID_NODE_NAME',
            '节点名称不能超过 200 个字符',
        );
    }

    let originalParsed = [];
    try {
        originalParsed = ProxyUtils.parse(trimmedRaw);
    } catch {
        originalParsed = [];
    }
    if (!Array.isArray(originalParsed) || originalParsed.length === 0) {
        throw makeLocalNodeError(
            400,
            'INVALID_NODE_RAW',
            '原始节点格式无法解析，请检查节点内容',
        );
    }

    const candidate = buildRenamedRawCandidate(trimmedRaw, cleanName);
    if (!candidate) {
        throw makeLocalNodeError(
            400,
            'UNSUPPORTED_RENAME_FORMAT',
            '该节点格式暂不支持快捷改名，请直接编辑原始节点内容',
        );
    }

    let verified = [];
    try {
        verified = ProxyUtils.parse(candidate);
    } catch {
        verified = [];
    }

    if (
        !Array.isArray(verified) ||
        verified.length !== 1 ||
        String(verified[0]?.name ?? '').trim() !== cleanName
    ) {
        throw makeLocalNodeError(
            400,
            'RENAME_VERIFY_FAILED',
            '快捷改名校验失败（名称可能包含当前协议不支持的字符），请尝试其他名称或直接编辑原始内容',
        );
    }

    return {
        item: formatParsedNodeItem(candidate, verified[0]),
    };
}
