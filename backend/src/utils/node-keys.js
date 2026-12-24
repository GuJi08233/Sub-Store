// 旧键始于非空的订阅名。重名序号放在订阅名前，任何原始节点名都无法占用它。
const ordinalPrefix = /^::\d+::/;
const legacySuffix = /#([2-9]|[1-9]\d+)~*$/;

function numberedKey(subName, name, ordinal) {
    return `::${ordinal}::${subName}::${JSON.stringify(name)}`;
}

export function assignNodeKeys(subName, proxies) {
    const counts = new Map();
    return proxies.map((proxy) => {
        const name = String(proxy?.name ?? '');
        const ordinal = (counts.get(name) || 0) + 1;
        counts.set(name, ordinal);
        // 原名形如 HK#2、HK#2~ 时也编码，避免新勾选被当成待迁移的旧键。
        const key =
            ordinal === 1 && !legacySuffix.test(name)
                ? `${subName}::${name}`
                : numberedKey(subName, name, ordinal);
        return { key, proxy };
    });
}

export function nodeKeySubName(key) {
    const plain = key.replace(ordinalPrefix, '');
    const index = plain.indexOf('::');
    return index > 0 ? plain.slice(0, index) : '';
}

export function renameNodeKey(key, oldName, newName) {
    if (nodeKeySubName(key) !== oldName) return key;
    const prefix = key.match(ordinalPrefix)?.[0] || '';
    return prefix + newName + key.slice(prefix.length + oldName.length);
}

// 只在首次匹配旧键时解析，失败或没有候选的订阅留到下次加载。
export function isLegacyNodeKey(key) {
    return !ordinalPrefix.test(key) && legacySuffix.test(key);
}

export function resolveLegacyNodeKey(key, available, excluded) {
    if (!isLegacyNodeKey(key)) return null;
    const subName = nodeKeySubName(key);
    if (!subName) return null;
    const name = key.slice(subName.length + 2);
    const match = name.match(legacySuffix);
    if (!match) return null;
    const duplicate = numberedKey(
        subName,
        name.slice(0, match.index),
        match[1],
    );
    const literal = numberedKey(subName, name, 1);
    if (!available.has(duplicate) && !available.has(literal)) return null;

    // 过渡版本用 ~ 避让已有原名。若首次迁移前已经出现同名原始节点，
    // 无法判断原来勾选的是哪一个。序号 0 保留待复核的旧选择，不匹配任何节点。
    if (name.endsWith('~')) {
        const wasAlias =
            available.has(duplicate) &&
            available.has(numberedKey(subName, name.slice(0, -1), 1));
        if (wasAlias && !available.has(literal)) return [duplicate];
        if (excluded) return [duplicate, literal];
        if (wasAlias) return [numberedKey(subName, name, 0)];
        return available.has(literal) ? [literal] : null;
    }

    // master 的 HK#2 同时命中第二个 HK 与原名 HK#2。排除保留两者，
    // 自选只保留实际存在的节点，避免以后新增的原名自动被勾选。
    return excluded
        ? [duplicate, literal]
        : [duplicate, literal].filter((k) => available.has(k));
}
