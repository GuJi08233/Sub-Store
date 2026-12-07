const MAX_REGEX_LENGTH = 200;
const MAX_QUANTIFIER_BOUND = 100;
const MAX_SAFE_BOUNDED_GROUP_REPEAT = 4;

function parseBracedQuantifier(pattern, startIndex) {
    if (pattern[startIndex] !== '{') return null;
    const closeIndex = pattern.indexOf('}', startIndex + 1);
    if (closeIndex === -1) return null;
    const body = pattern.slice(startIndex + 1, closeIndex);
    const match = body.match(/^(\d+)(?:,(\d*))?$/);
    if (!match) return null;
    const min = Number(match[1]);
    const hasComma = body.includes(',');
    const max = hasComma
        ? match[2] === ''
            ? Infinity
            : Number(match[2])
        : min;
    return {
        min,
        max,
        unbounded: !Number.isFinite(max),
        endIndex: closeIndex,
    };
}

export function validateSafeRegexPattern(raw, { maxLength = MAX_REGEX_LENGTH } = {}) {
    const pattern = String(raw || '').trim();
    if (!pattern) {
        return { valid: true, pattern: '' };
    }
    if (pattern.length > maxLength) {
        return {
            valid: false,
            reason: `正则表达式长度不能超过 ${maxLength} 个字符`,
        };
    }

    let inCharClass = false;
    let escaped = false;
    const groupStack = [];
    let lastClosedGroup = null;
    let prevTokenWasWildcardQuant = false;

    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];

        if (escaped) {
            if (!inCharClass && ch >= '1' && ch <= '9') {
                return {
                    valid: false,
                    reason: '正则表达式不允许使用反向引用（如 \\1）',
                };
            }
            escaped = false;
            lastClosedGroup = null;
            prevTokenWasWildcardQuant = false;
            continue;
        }

        if (ch === '\\') {
            escaped = true;
            continue;
        }

        if (inCharClass) {
            if (ch === ']') {
                inCharClass = false;
                lastClosedGroup = null;
                prevTokenWasWildcardQuant = false;
            }
            continue;
        }

        if (ch === '[') {
            inCharClass = true;
            lastClosedGroup = null;
            prevTokenWasWildcardQuant = false;
            continue;
        }

        if (ch === '(') {
            groupStack.push({
                hasQuantifier: false,
                hasUnboundedQuantifier: false,
                hasAlternation: false,
            });
            lastClosedGroup = null;
            prevTokenWasWildcardQuant = false;
            if (pattern[i + 1] === '?') {
                const next2 = pattern[i + 2];
                if (next2 === ':' || next2 === '=' || next2 === '!') {
                    i += 2;
                } else if (
                    next2 === '<' &&
                    (pattern[i + 3] === '=' || pattern[i + 3] === '!')
                ) {
                    i += 3;
                } else if (next2 === '<') {
                    const nameEnd = pattern.indexOf('>', i + 3);
                    if (nameEnd !== -1) {
                        i = nameEnd;
                    }
                }
            }
            continue;
        }

        if (ch === ')') {
            const closed = groupStack.pop() || null;
            if (closed && groupStack.length > 0) {
                const parent = groupStack[groupStack.length - 1];
                if (closed.hasQuantifier) parent.hasQuantifier = true;
                if (closed.hasUnboundedQuantifier) {
                    parent.hasUnboundedQuantifier = true;
                }
            }
            lastClosedGroup = closed;
            prevTokenWasWildcardQuant = false;
            continue;
        }

        if (ch === '|') {
            if (groupStack.length > 0) {
                groupStack[groupStack.length - 1].hasAlternation = true;
            }
            lastClosedGroup = null;
            prevTokenWasWildcardQuant = false;
            continue;
        }

        let quant = null;
        if (ch === '*' || ch === '+') {
            quant = {
                min: ch === '+' ? 1 : 0,
                max: Infinity,
                unbounded: true,
                endIndex: i,
            };
        } else if (ch === '?') {
            quant = {
                min: 0,
                max: 1,
                unbounded: false,
                endIndex: i,
            };
        } else if (ch === '{') {
            quant = parseBracedQuantifier(pattern, i);
        }

        if (quant) {
            if (
                quant.min > MAX_QUANTIFIER_BOUND ||
                (Number.isFinite(quant.max) && quant.max > MAX_QUANTIFIER_BOUND)
            ) {
                return {
                    valid: false,
                    reason: `正则量词重复次数不能超过 ${MAX_QUANTIFIER_BOUND}`,
                };
            }

            const isRepeating = quant.unbounded || quant.max > 1;
            const prevChar = i > 0 ? pattern[i - 1] : '';
            const isWildcardQuant =
                prevChar === '.' && quant.unbounded && !lastClosedGroup;

            if (isWildcardQuant && prevTokenWasWildcardQuant) {
                return {
                    valid: false,
                    reason: '正则表达式包含连续通配量词，存在回溯风险',
                };
            }

            if (isRepeating && lastClosedGroup) {
                if (
                    lastClosedGroup.hasUnboundedQuantifier ||
                    (lastClosedGroup.hasQuantifier &&
                        (quant.unbounded ||
                            quant.max > MAX_SAFE_BOUNDED_GROUP_REPEAT))
                ) {
                    return {
                        valid: false,
                        reason: '正则表达式包含嵌套重复量词，存在 ReDoS 回溯风险',
                    };
                }
                if (
                    lastClosedGroup.hasAlternation &&
                    (quant.unbounded || quant.max > 5)
                ) {
                    return {
                        valid: false,
                        reason: '正则表达式包含重复分支结构，存在 ReDoS 回溯风险',
                    };
                }
            }

            if (isRepeating && groupStack.length > 0) {
                const top = groupStack[groupStack.length - 1];
                top.hasQuantifier = true;
                if (quant.unbounded) {
                    top.hasUnboundedQuantifier = true;
                }
            }

            i = quant.endIndex;
            // Skip lazy/possessive modifier after quantifier (e.g. *?, +?)
            if (pattern[i + 1] === '?') {
                i += 1;
            }
            lastClosedGroup = null;
            prevTokenWasWildcardQuant = isWildcardQuant;
            continue;
        }

        lastClosedGroup = null;
        if (ch !== '.') {
            prevTokenWasWildcardQuant = false;
        }
    }

    try {
        new RegExp(pattern, 'i');
    } catch (err) {
        return {
            valid: false,
            reason: `排除规则正则表达式无效: ${err?.message ?? err}`,
        };
    }

    return { valid: true, pattern };
}

export function compileSafeRegex(raw, flags = 'i', options = {}) {
    const check = validateSafeRegexPattern(raw, options);
    if (!check.valid || !check.pattern) return null;
    try {
        return new RegExp(check.pattern, flags);
    } catch {
        return null;
    }
}
