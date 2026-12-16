import $ from '@/core/app';
import { COLLECTIONS_KEY, FILES_KEY, SUBS_KEY } from '@/constants';
import { failed, success } from '@/restful/response';
import {
    InternalServerError,
    RequestInvalidError,
    ResourceNotFoundError,
} from '@/restful/errors';
import { produceArtifact } from '@/restful/sync';
import { ProxyUtils } from '@/core/proxy-utils';
import { getPlatformFromHeaders } from '@/utils/user-agent';
import { formatDateTime } from '@/utils';
import { runWithUserContext } from '@/utils/user-store';
import {
    authenticateUserAsync,
    buildClearSessionCookieHeader,
    buildSessionCookieHeader,
    changeOwnPassword,
    checkLoginRateLimit,
    clearLoginFailures,
    createCustomLink,
    createUser,
    deleteCustomLink,
    deleteUser,
    filterAllowedPublicQuery,
    getClientIp,
    hasForbiddenPublicQueryOverride,
    isInitialized,
    listCustomLinks,
    listUsers,
    recordLoginFailure,
    resolveCustomLinkByToken,
    rotateOwnSubKey,
    setupAdmin,
    updateCustomLink,
    updateUser,
    verifySessionCookie,
} from '@/utils/auth';
import { compileSafeRegex } from '@/utils/safe-regex';
import {
    parseLocalNodeEntries,
    renameLocalNodeRaw,
} from '@/utils/local-nodes';
import {
    renderAccountPage,
    renderAdminPage,
    renderLoginPage,
    renderSetupPage,
} from '@/utils/auth-ui';
import {
    getSanitizedNotifyConfig,
    loadNotifyConfig,
    runUserSubscriptionAlertCheck,
    sendTelegramMessage,
    updateNotifyConfig,
} from '@/utils/telegram-notify';

function sendAuthError(res, err) {
    const status = err?.statusCode || 500;
    const code = err?.code || 'AUTH_ERROR';
    const message = err?.message || '操作失败';
    if (status === 404) {
        return failed(res, new ResourceNotFoundError(code, message), 404);
    }
    if (status >= 500) {
        return failed(res, new InternalServerError(code, message), status);
    }
    return failed(res, new RequestInvalidError(code, message), status);
}

function sendHtml(res, html, status = 200) {
    res.set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
    })
        .status(status)
        .send(html);
}

function requireSession(req, res) {
    const user = verifySessionCookie(req.headers?.cookie);
    if (!user) {
        failed(
            res,
            new RequestInvalidError('UNAUTHORIZED', '请先登录'),
            401,
        );
        return null;
    }
    return user;
}

function requireAdmin(req, res) {
    const user = requireSession(req, res);
    if (!user) return null;
    if (user.role !== 'admin') {
        failed(
            res,
            new RequestInvalidError('FORBIDDEN', '仅管理员可执行此操作'),
            403,
        );
        return null;
    }
    return user;
}

function parseLinkQueryString(rawQuery) {
    const parsed = {};
    if (!rawQuery || typeof rawQuery !== 'string') return parsed;
    const params = new URLSearchParams(rawQuery);
    for (const [k, v] of params.entries()) {
        parsed[k] = v === '' ? true : v;
    }
    return parsed;
}

function buildQueryString(queryObj) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(queryObj || {})) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) {
            value.forEach((v) => params.append(key, String(v)));
        } else {
            params.append(key, String(value));
        }
    }
    return params.toString();
}

function getUnifiedContentType(platform) {
    const p = String(platform || '').toLowerCase();
    if (['json', 'sing-box'].includes(p)) {
        return 'application/json; charset=utf-8';
    }
    if (['clash', 'clashmeta', 'stash', 'egern'].includes(p)) {
        return 'text/yaml; charset=utf-8';
    }
    return 'text/plain; charset=utf-8';
}

function buildContentDisposition(displayName) {
    const asciiFallback =
        String(displayName || 'subscription')
            .replace(/[^\x20-\x7E]/g, '_')
            .replace(/["\\]/g, '_') || 'subscription';
    return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(
        displayName || 'subscription',
    )}`;
}

function isTruthyFlag(val) {
    return ['1', 'true', 'yes', 'on'].includes(
        String(val || '')
            .trim()
            .toLowerCase(),
    );
}

function assignNodeKeys(subName, proxies) {
    const counts = new Map();
    const result = [];
    for (const proxy of Array.isArray(proxies) ? proxies : []) {
        const baseName = String(proxy?.name ?? '');
        const count = (counts.get(baseName) || 0) + 1;
        counts.set(baseName, count);
        const key =
            count === 1
                ? `${subName}::${baseName}`
                : `${subName}::${baseName}#${count}`;
        result.push({ key, proxy });
    }
    return result;
}

function getSubNodePrefix(sub) {
    return typeof sub?.nodePrefix === 'string' ? sub.nodePrefix : '';
}

function compileExcludeRegex(pattern) {
    return compileSafeRegex(pattern, 'i');
}

function extractSubNamesFromNodeKeys(keys) {
    const names = new Set();
    for (const key of keys) {
        if (typeof key !== 'string') continue;
        const idx = key.indexOf('::');
        if (idx > 0) {
            names.add(key.slice(0, idx));
        }
    }
    return names;
}

async function fetchSubscriptionProxies(
    sub,
    { noCache = false, proxy, ua, noFlow = true } = {},
) {
    if (!sub || !sub.name) {
        return { proxies: [], filteredOutCount: 0 };
    }
    if (
        sub.source === 'local' &&
        !['localFirst', 'remoteFirst'].includes(sub.mergeSources) &&
        !String(sub.content || '').trim()
    ) {
        return { proxies: [], filteredOutCount: 0 };
    }

    const proxies = await produceArtifact({
        type: 'subscription',
        name: sub.name,
        platform: 'JSON',
        produceType: 'internal',
        noCache,
        proxy,
        ua: sub.passThroughUA ? ua : undefined,
        noFlow,
        ignoreFailedRemoteSub: false,
    });
    const list = Array.isArray(proxies) ? proxies : [];
    const subExcludeRe = compileExcludeRegex(sub.excludeFilter);
    if (!subExcludeRe) {
        return { proxies: list, filteredOutCount: 0 };
    }
    const kept = [];
    let filteredOutCount = 0;
    for (const item of list) {
        if (subExcludeRe.test(String(item?.name ?? ''))) {
            filteredOutCount++;
        } else {
            kept.push(item);
        }
    }
    return { proxies: kept, filteredOutCount };
}

async function handleUnifiedSubscription(req, res, next) {
    if (hasForbiddenPublicQueryOverride(req.query)) {
        failed(
            res,
            new RequestInvalidError(
                'UNSUPPORTED_PUBLIC_QUERY_OVERRIDE',
                '公开统一订阅链接不允许覆盖来源、代理或脚本参数',
            ),
            400,
        );
        return;
    }

    const resolved = resolveCustomLinkByToken(req.params.token, {
        recordAccess: true,
    });
    if (!resolved) {
        res.status(404).send('Subscription link not found or expired');
        return;
    }

    const { link, owner } = resolved;
    const linkQuery = parseLinkQueryString(link.query);
    const safeReqQuery = filterAllowedPublicQuery(req.query);
    const mergedQuery = {
        ...linkQuery,
        ...safeReqQuery,
    };
    const effectiveTarget =
        req.params.target ||
        safeReqQuery.target ||
        safeReqQuery.platform ||
        link.target ||
        '';

    if (link.sourceType === 'all') {
        const platform =
            effectiveTarget ||
            getPlatformFromHeaders(req.headers) ||
            'JSON';

        return runWithUserContext(owner.id, async () => {
            try {
                const prettyYaml =
                    mergedQuery.prettyYaml ?? mergedQuery['pretty-yaml'];
                const produceOpts = {
                    'include-unsupported-proxy':
                        mergedQuery.includeUnsupportedProxy,
                    prettyYaml,
                };

                const selectionMode = ['all', 'selected', 'subs'].includes(
                    link.selectionMode,
                )
                    ? link.selectionMode
                    : 'all';
                const selectedSubsSet = new Set(
                    Array.isArray(link.selectedSubs) ? link.selectedSubs : [],
                );
                const selectedSet = new Set(
                    Array.isArray(link.selectedNodes) ? link.selectedNodes : [],
                );
                const excludedSet = new Set(
                    Array.isArray(link.excludedNodes) ? link.excludedNodes : [],
                );

                const rawSubs = $.read(SUBS_KEY);
                const allSubs = Array.isArray(rawSubs) ? rawSubs : [];

                let targetSubs;
                if (selectionMode === 'subs') {
                    const neededSubNames = new Set([
                        ...selectedSubsSet,
                        ...extractSubNamesFromNodeKeys(selectedSet),
                    ]);
                    targetSubs =
                        neededSubNames.size === 0
                            ? []
                            : allSubs.filter(
                                  (s) => s?.name && neededSubNames.has(s.name),
                              );
                } else if (selectionMode === 'selected') {
                    if (selectedSet.size === 0) {
                        targetSubs = [];
                    } else {
                        const neededSubNames =
                            extractSubNamesFromNodeKeys(selectedSet);
                        targetSubs = allSubs.filter(
                            (s) => s?.name && neededSubNames.has(s.name),
                        );
                    }
                } else {
                    targetSubs = allSubs.filter((s) => Boolean(s?.name));
                }

                const linkExcludeRe = compileExcludeRegex(link.excludeFilter);
                const strictSubError =
                    mergedQuery.ignoreFailedRemoteSub === false ||
                    mergedQuery.ignoreFailedRemoteSub === 'false';
                const reqUa =
                    req.headers['user-agent'] || req.headers['User-Agent'];

                let filteredProxies = [];
                if (targetSubs.length > 0) {
                    const perSubResults = await Promise.all(
                        targetSubs.map(async (sub) => {
                            try {
                                const { proxies } =
                                    await fetchSubscriptionProxies(sub, {
                                        noCache: isTruthyFlag(
                                            mergedQuery.noCache,
                                        ),
                                        proxy: mergedQuery.proxy,
                                        ua: reqUa,
                                        noFlow:
                                            mergedQuery.noFlow !== undefined
                                                ? isTruthyFlag(
                                                      mergedQuery.noFlow,
                                                  )
                                                : true,
                                    });
                                return {
                                    subName: sub.name,
                                    prefix: getSubNodePrefix(sub),
                                    items: assignNodeKeys(sub.name, proxies),
                                };
                            } catch (err) {
                                if (strictSubError) {
                                    throw err;
                                }
                                $.error(
                                    `统一订阅忽略子订阅 ${sub.name} 拉取失败: ${
                                        err?.message ?? err
                                    }`,
                                );
                                return {
                                    subName: sub.name,
                                    prefix: '',
                                    items: [],
                                };
                            }
                        }),
                    );

                    for (const { subName, prefix, items } of perSubResults) {
                        const isFollowedSub = selectedSubsSet.has(subName);
                        for (const { key, proxy } of items) {
                            let keep;
                            if (selectionMode === 'subs') {
                                keep = isFollowedSub
                                    ? !excludedSet.has(key)
                                    : selectedSet.has(key);
                            } else if (selectionMode === 'selected') {
                                keep = selectedSet.has(key);
                            } else {
                                keep = !excludedSet.has(key);
                            }
                            if (!keep) continue;
                            const rawName = String(proxy?.name ?? '');
                            if (linkExcludeRe && linkExcludeRe.test(rawName)) {
                                continue;
                            }
                            filteredProxies.push(
                                prefix
                                    ? {
                                          ...proxy,
                                          name: `${prefix}${rawName}`,
                                      }
                                    : proxy,
                            );
                        }
                    }
                }

                const output = ProxyUtils.produce(
                    filteredProxies,
                    platform,
                    mergedQuery.produceType,
                    produceOpts,
                );

                const body =
                    typeof output === 'string'
                        ? output
                        : JSON.stringify(output, null, 2);
                const fileName = `${link.name || 'unified'}_${formatDateTime(
                    new Date(),
                )}`;
                res.set('Content-Type', getUnifiedContentType(platform));
                res.set('Cache-Control', 'no-store');
                res.set(
                    'Content-Disposition',
                    buildContentDisposition(fileName),
                );
                res.status(200).send(body);
            } catch (err) {
                failed(
                    res,
                    new InternalServerError(
                        'UNIFIED_SUB_ERROR',
                        `生成统一订阅失败: ${err?.message ?? err}`,
                    ),
                );
            }
        });
    }

    if (effectiveTarget && !mergedQuery.target && !mergedQuery.platform) {
        mergedQuery.target = effectiveTarget;
    }

    const encodedName = encodeURIComponent(link.sourceName);
    let targetPath;
    if (link.sourceType === 'sub') {
        targetPath = `/download/${encodedName}`;
    } else if (link.sourceType === 'col') {
        targetPath = `/download/collection/${encodedName}`;
    } else if (link.sourceType === 'file') {
        targetPath = `/api/file/${encodedName}`;
    } else {
        res.status(404).send('Unsupported unified link source type');
        return;
    }

    const qs = buildQueryString(mergedQuery);
    req.url = qs ? `${targetPath}?${qs}` : targetPath;
    req.query = mergedQuery;
    req._subStoreUnifiedBypass = true;

    return runWithUserContext(owner.id, () => next());
}

export default function registerAuthRoutes($app) {
    // HTML pages
    $app.get('/auth/setup', (req, res) => {
        if (isInitialized()) {
            res.redirect('/auth/login');
            return;
        }
        sendHtml(res, renderSetupPage());
    });

    $app.get('/auth/login', (req, res) => {
        if (!isInitialized()) {
            res.redirect('/auth/setup');
            return;
        }
        const user = verifySessionCookie(req.headers?.cookie);
        if (user) {
            const redirect =
                typeof req.query?.redirect === 'string' &&
                req.query.redirect.startsWith('/') &&
                !req.query.redirect.startsWith('//') &&
                !req.query.redirect.startsWith('/\\')
                    ? req.query.redirect
                    : '/';
            res.redirect(redirect);
            return;
        }
        sendHtml(res, renderLoginPage(req.query?.redirect || '/'));
    });

    $app.get('/auth/account', (req, res) => {
        if (!isInitialized()) {
            res.redirect('/auth/setup');
            return;
        }
        const user = verifySessionCookie(req.headers?.cookie);
        if (!user) {
            res.redirect('/auth/login?redirect=/auth/account');
            return;
        }
        sendHtml(res, renderAccountPage(user));
    });

    $app.get('/auth/admin', (req, res) => {
        if (!isInitialized()) {
            res.redirect('/auth/setup');
            return;
        }
        const user = verifySessionCookie(req.headers?.cookie);
        if (!user) {
            res.redirect('/auth/login?redirect=/auth/admin');
            return;
        }
        if (user.role !== 'admin') {
            sendHtml(
                res,
                '<h1>403 Forbidden</h1><p>仅管理员可访问此页面。<a href="/">返回面板</a></p>',
                403,
            );
            return;
        }
        sendHtml(res, renderAdminPage(user));
    });

    // Auth & account APIs
    $app.get('/auth/api/status', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const user = verifySessionCookie(req.headers?.cookie);
        success(res, {
            authEnabled: true,
            initialized: isInitialized(),
            authenticated: Boolean(user),
            user,
        });
    });

    $app.post('/auth/api/setup', (req, res) => {
        try {
            const user = setupAdmin(req.body || {});
            res.set('Set-Cookie', buildSessionCookieHeader(user, req));
            success(res, { user }, 201);
        } catch (err) {
            sendAuthError(res, err);
        }
    });

    $app.post('/auth/api/login', async (req, res) => {
        const ip = getClientIp(req);
        const loginUsername = String(req.body?.username || '').trim();
        const rate = checkLoginRateLimit(ip, loginUsername);
        if (!rate.allowed) {
            failed(
                res,
                new RequestInvalidError(
                    'TOO_MANY_ATTEMPTS',
                    `登录失败次数过多，请在 ${rate.retryAfterSec} 秒后重试`,
                ),
                429,
            );
            return;
        }

        try {
            const user = await authenticateUserAsync(req.body || {});
            clearLoginFailures(ip, loginUsername);
            res.set('Set-Cookie', buildSessionCookieHeader(user, req));
            success(res, { user });
        } catch (err) {
            if (err?.statusCode === 401) {
                recordLoginFailure(ip, loginUsername);
            }
            sendAuthError(res, err);
        }
    });

    $app.post('/auth/api/logout', (req, res) => {
        res.set('Set-Cookie', buildClearSessionCookieHeader(req));
        success(res);
    });

    $app.get('/auth/api/me', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const user = requireSession(req, res);
        if (!user) return;

        const sources = runWithUserContext(user.id, () => {
            const subs = ($.read(SUBS_KEY) || []).map((s) => ({
                name: s.name,
                displayName: s.displayName || '',
            }));
            const collections = ($.read(COLLECTIONS_KEY) || []).map((c) => ({
                name: c.name,
                displayName: c.displayName || '',
            }));
            const files = ($.read(FILES_KEY) || []).map((f) => ({
                name: f.name,
                displayName: f.displayName || '',
            }));
            return { subs, collections, files };
        });

        success(res, { user, sources });
    });

    $app.post('/auth/api/me/password', (req, res) => {
        const user = requireSession(req, res);
        if (!user) return;
        try {
            const updated = changeOwnPassword(user.id, req.body || {});
            res.set('Set-Cookie', buildSessionCookieHeader(updated, req));
            success(res, { user: updated });
        } catch (err) {
            sendAuthError(res, err);
        }
    });

    $app.post('/auth/api/me/sub-key/rotate', (req, res) => {
        const user = requireSession(req, res);
        if (!user) return;
        try {
            const updated = rotateOwnSubKey(user.id);
            success(res, { user: updated });
        } catch (err) {
            sendAuthError(res, err);
        }
    });

    // Per-user Telegram subscription expiry & traffic alert notifications
    $app.route('/auth/api/notify')
        .get((req, res) => {
            res.set('Cache-Control', 'no-store');
            const user = requireSession(req, res);
            if (!user) return;
            try {
                success(res, getSanitizedNotifyConfig(user.id));
            } catch (err) {
                sendAuthError(res, err);
            }
        })
        .put((req, res) => {
            res.set('Cache-Control', 'no-store');
            const user = requireSession(req, res);
            if (!user) return;
            try {
                const updated = updateNotifyConfig(user.id, req.body || {}, {
                    allowPrivateHosts: user.role === 'admin',
                });
                success(res, updated);
            } catch (err) {
                sendAuthError(res, err);
            }
        });

    $app.post('/auth/api/notify/test', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const user = requireSession(req, res);
        if (!user) return;
        try {
            const saved = loadNotifyConfig(user.id);
            const body = req.body || {};
            const botToken =
                typeof body.botToken === 'string' && body.botToken.trim() !== ''
                    ? body.botToken.trim()
                    : saved.botToken;
            const chatId =
                body.chatId !== undefined
                    ? String(body.chatId || '').trim()
                    : saved.chatId;
            const apiBaseUrl =
                body.apiBaseUrl !== undefined &&
                String(body.apiBaseUrl || '').trim() !== ''
                    ? String(body.apiBaseUrl).trim()
                    : saved.apiBaseUrl;
            const proxy =
                body.proxy !== undefined
                    ? String(body.proxy || '').trim()
                    : saved.proxy;

            await sendTelegramMessage({
                botToken,
                chatId,
                apiBaseUrl,
                proxy,
                allowPrivateHosts: user.role === 'admin',
                text: `✅ Sub-Store Telegram 通知测试成功！\n账号：${
                    user.displayName || user.username
                }\n时间：${formatDateTime(new Date())}`,
            });
            success(res, { sent: true });
        } catch (err) {
            sendAuthError(res, err);
        }
    });

    $app.post('/auth/api/notify/check', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const user = requireSession(req, res);
        if (!user) return;
        try {
            const result = await runUserSubscriptionAlertCheck(user.id, {
                force: Boolean(req.body?.force),
                bypassCache: true,
                sendNotifications: true,
            });
            success(res, result);
        } catch (err) {
            sendAuthError(res, err);
        }
    });

    // Node pool across user's subscriptions
    $app.get('/auth/api/nodes', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const user = requireSession(req, res);
        if (!user) return;

        const refresh =
            isTruthyFlag(req.query?.refresh) ||
            isTruthyFlag(req.query?.noCache);
        const targetSub = String(req.query?.sub || '').trim();
        const reqUa = req.headers['user-agent'] || req.headers['User-Agent'];

        return runWithUserContext(user.id, async () => {
            try {
                const rawSubs = $.read(SUBS_KEY);
                const allSubs = Array.isArray(rawSubs) ? rawSubs : [];
                const targetSubs = targetSub
                    ? allSubs.filter((s) => s?.name === targetSub)
                    : allSubs.filter((s) => Boolean(s?.name));

                const subscriptions = await Promise.all(
                    targetSubs.map(async (sub) => {
                        try {
                            const { proxies, filteredOutCount } =
                                await fetchSubscriptionProxies(sub, {
                                    noCache: refresh,
                                    ua: reqUa,
                                    noFlow: true,
                                });
                            const prefix = getSubNodePrefix(sub);
                            const keyed = assignNodeKeys(sub.name, proxies);
                            const nodes = keyed.map(({ key, proxy }) => {
                                const rawName = String(proxy?.name ?? '');
                                return {
                                    key,
                                    subName: sub.name,
                                    subDisplayName: sub.displayName || sub.name,
                                    originalName: rawName,
                                    name: prefix
                                        ? `${prefix}${rawName}`
                                        : rawName,
                                    type: String(proxy?.type || 'unknown'),
                                    server: String(proxy?.server || ''),
                                    port: proxy?.port ?? '',
                                    network: String(proxy?.network || ''),
                                    tls: Boolean(
                                        proxy?.tls ||
                                            proxy?.['reality-opts'] ||
                                            proxy?.sni,
                                    ),
                                    udp: Boolean(proxy?.udp),
                                };
                            });
                            return {
                                name: sub.name,
                                displayName: sub.displayName || sub.name,
                                nodePrefix: prefix,
                                excludeFilter: String(
                                    sub.excludeFilter || '',
                                ).trim(),
                                filteredOutCount,
                                source: sub.source || 'remote',
                                url: sub.url || '',
                                status: 'ok',
                                error: null,
                                nodeCount: nodes.length,
                                nodes,
                            };
                        } catch (err) {
                            return {
                                name: sub.name,
                                displayName: sub.displayName || sub.name,
                                nodePrefix: getSubNodePrefix(sub),
                                excludeFilter: String(
                                    sub.excludeFilter || '',
                                ).trim(),
                                filteredOutCount: 0,
                                source: sub.source || 'remote',
                                url: sub.url || '',
                                status: 'error',
                                error: String(err?.message ?? err),
                                nodeCount: 0,
                                nodes: [],
                            };
                        }
                    }),
                );

                const totalNodes = subscriptions.reduce(
                    (sum, item) => sum + item.nodeCount,
                    0,
                );
                success(res, {
                    fetchedAt: Date.now(),
                    totalNodes,
                    subscriptions,
                });
            } catch (err) {
                sendAuthError(res, err);
            }
        });
    });

    // Local subscription visual node parsing & lossless renaming
    $app.post('/auth/api/local-nodes/parse', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const user = requireSession(req, res);
        if (!user) return;
        try {
            const rawContent = req.body?.content;
            if (
                rawContent !== undefined &&
                rawContent !== null &&
                typeof rawContent !== 'string'
            ) {
                failed(
                    res,
                    new RequestInvalidError(
                        'INVALID_CONTENT',
                        '节点内容必须为文本字符串',
                    ),
                    400,
                );
                return;
            }
            const parsed = parseLocalNodeEntries(rawContent || '');
            success(res, parsed);
        } catch (err) {
            sendAuthError(res, err);
        }
    });

    $app.post('/auth/api/local-nodes/rename', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const user = requireSession(req, res);
        if (!user) return;
        try {
            const result = renameLocalNodeRaw(
                req.body?.raw,
                req.body?.name,
            );
            success(res, result);
        } catch (err) {
            sendAuthError(res, err);
        }
    });

    // Unified subscription link management
    $app.route('/auth/api/links')
        .get((req, res) => {
            const user = requireSession(req, res);
            if (!user) return;
            success(res, listCustomLinks(user.id));
        })
        .post((req, res) => {
            const user = requireSession(req, res);
            if (!user) return;
            try {
                const link = createCustomLink(user.id, req.body || {});
                success(res, link, 201);
            } catch (err) {
                sendAuthError(res, err);
            }
        });

    $app.route('/auth/api/links/:id')
        .patch((req, res) => {
            const user = requireSession(req, res);
            if (!user) return;
            try {
                const link = updateCustomLink(
                    user.id,
                    req.params.id,
                    req.body || {},
                );
                success(res, link);
            } catch (err) {
                sendAuthError(res, err);
            }
        })
        .delete((req, res) => {
            const user = requireSession(req, res);
            if (!user) return;
            try {
                const link = deleteCustomLink(user.id, req.params.id);
                success(res, link);
            } catch (err) {
                sendAuthError(res, err);
            }
        });

    // Admin user management
    $app.route('/auth/api/admin/users')
        .get((req, res) => {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            success(res, listUsers());
        })
        .post((req, res) => {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            try {
                const created = createUser(req.body || {});
                success(res, created, 201);
            } catch (err) {
                sendAuthError(res, err);
            }
        });

    $app.route('/auth/api/admin/users/:id')
        .patch((req, res) => {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            try {
                const updated = updateUser(
                    req.params.id,
                    req.body || {},
                    admin.id,
                );
                success(res, updated);
            } catch (err) {
                sendAuthError(res, err);
            }
        })
        .delete((req, res) => {
            const admin = requireAdmin(req, res);
            if (!admin) return;
            try {
                const removed = deleteUser(req.params.id, admin.id);
                success(res, removed);
            } catch (err) {
                sendAuthError(res, err);
            }
        });

    // Public unified subscription endpoints
    $app.get('/s/:token/:target', handleUnifiedSubscription);
    $app.get('/s/:token', handleUnifiedSubscription);
}
