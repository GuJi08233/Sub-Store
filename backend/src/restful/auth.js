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
import { assignNodeKeys, nodeKeySubName } from '@/utils/node-keys';
import {
    authenticateUserAsync,
    buildClearSessionCookieHeader,
    buildSessionCookieHeader,
    canApiKeyAccessLink,
    canApiKeyAccessLinksList,
    canApiKeyAccessSub,
    canApiKeyAccessSubsList,
    changeOwnPassword,
    checkLoginRateLimit,
    clearLoginFailures,
    createApiKey,
    createCustomLink,
    createUser,
    deleteApiKey,
    deleteCustomLink,
    deleteUser,
    extractApiKeyFromRequest,
    filterAllowedPublicQuery,
    filterLinksForApiKey,
    filterSubsForApiKey,
    getClientIp,
    hasForbiddenPublicQueryOverride,
    isInitialized,
    listApiKeys,
    listCustomLinks,
    listUsers,
    migrateNodeSelections,
    recordLoginFailure,
    resolveCustomLinkByToken,
    rotateOwnSubKey,
    setupAdmin,
    updateApiKey,
    updateCustomLink,
    updateUser,
    verifySessionCookie,
} from '@/utils/auth';
import {
    enforceApiKeyGuard,
    listApiKeyAuditLogs,
} from '@/utils/api-key-guard';
import {
    computeContentHash,
    computeContentLength,
    countSubscriptionNodes,
    extractRemoteUrlMeta,
    formatEtag,
    getSubSnapshotById,
    listSubSnapshots,
    saveSubSnapshot,
} from '@/utils/sub-content';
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

function sendApiKeyForbidden(
    req,
    res,
    message = '当前 API 密钥无权执行此操作',
) {
    if (req && req._subStoreApiAudit) {
        req._subStoreApiAudit.errorCode = 'API_KEY_FORBIDDEN';
    }
    failed(res, new RequestInvalidError('API_KEY_FORBIDDEN', message), 403);
}

function requireSession(req, res) {
    const apiKeyHeader = extractApiKeyFromRequest(req);
    if (apiKeyHeader.presented) {
        const guard = enforceApiKeyGuard(req, res, {
            checkRateLimit: false,
            recordUsage: false,
            targetType: 'other',
            targetId: req.path || '',
        });
        if (guard.ok) {
            sendApiKeyForbidden(
                req,
                res,
                '该接口仅允许网页登录后操作，API 密钥无权访问',
            );
        }
        return null;
    }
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

function requireAuth(req, res, meta = {}) {
    const guard = enforceApiKeyGuard(req, res, {
        checkRateLimit: true,
        recordUsage: true,
        targetType: meta.targetType || 'other',
        targetId: meta.targetId || req.path || '',
    });
    if (guard.isApiKey) {
        if (!guard.ok) return null;
        return { user: guard.user, apiKey: guard.apiKey };
    }
    const user = verifySessionCookie(req.headers?.cookie);
    if (!user) {
        failed(
            res,
            new RequestInvalidError('UNAUTHORIZED', '请先登录'),
            401,
        );
        return null;
    }
    return { user, apiKey: null };
}

function getUserAllowedScopes(userId) {
    const allowedSubNames = runWithUserContext(userId, () => {
        const rawSubs = $.read(SUBS_KEY);
        const list = Array.isArray(rawSubs) ? rawSubs : [];
        return new Set(list.map((s) => s?.name).filter(Boolean));
    });
    const allowedLinkIds = new Set(
        listCustomLinks(userId)
            .map((l) => l?.id)
            .filter(Boolean),
    );
    return { allowedSubNames, allowedLinkIds };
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
        const name = nodeKeySubName(key);
        if (name) names.add(name);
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

                    const migrations = migrateNodeSelections(
                        owner.id,
                        perSubResults.map((s) => s.items),
                        link,
                    );
                    for (const field of Object.keys(migrations)) {
                        const set =
                            field === 'selectedNodes' ? selectedSet : excludedSet;
                        for (const [oldKey, keys] of migrations[field]) {
                            set.delete(oldKey);
                            for (const key of keys) set.add(key);
                        }
                    }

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
        const targetSub = String(req.query?.sub || '').trim();
        const auth = requireAuth(req, res, {
            targetType: 'sub',
            targetId: targetSub || '*',
        });
        if (!auth) return;
        const { user, apiKey } = auth;

        const refresh =
            isTruthyFlag(req.query?.refresh) ||
            isTruthyFlag(req.query?.noCache);
        const reqUa = req.headers['user-agent'] || req.headers['User-Agent'];

        if (apiKey) {
            if (targetSub) {
                if (!canApiKeyAccessSub(apiKey, targetSub, 'read')) {
                    sendApiKeyForbidden(
                        req,
                        res,
                        `当前 API 密钥无权读取订阅 ${targetSub} 的节点`,
                    );
                    return;
                }
            } else if (!canApiKeyAccessSubsList(apiKey)) {
                sendApiKeyForbidden(
                    req,
                    res,
                    '当前 API 密钥无权读取订阅节点池',
                );
                return;
            }
        }

        return runWithUserContext(user.id, async () => {
            try {
                const rawSubs = $.read(SUBS_KEY);
                const allSubs = Array.isArray(rawSubs) ? rawSubs : [];
                let targetSubs = targetSub
                    ? allSubs.filter((s) => s?.name === targetSub)
                    : allSubs.filter((s) => Boolean(s?.name));
                if (apiKey && !targetSub) {
                    targetSubs = filterSubsForApiKey(apiKey, targetSubs);
                }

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
                            const remoteMeta =
                                apiKey && sub.source !== 'local'
                                    ? extractRemoteUrlMeta(sub.url || '')
                                    : null;
                            return {
                                name: sub.name,
                                displayName: sub.displayName || sub.name,
                                nodePrefix: prefix,
                                excludeFilter: String(
                                    sub.excludeFilter || '',
                                ).trim(),
                                filteredOutCount,
                                source: sub.source || 'remote',
                                ...(apiKey
                                    ? remoteMeta
                                        ? {
                                              host: remoteMeta.host,
                                              urlHash: remoteMeta.urlHash,
                                          }
                                        : {}
                                    : { url: sub.url || '' }),
                                status: 'ok',
                                error: null,
                                nodeCount: nodes.length,
                                nodes,
                            };
                        } catch (err) {
                            const remoteMeta =
                                apiKey && sub.source !== 'local'
                                    ? extractRemoteUrlMeta(sub.url || '')
                                    : null;
                            let safeError = String(err?.message ?? err);
                            if (apiKey && sub.source !== 'local') {
                                const rawUrl = String(sub.url || '').trim();
                                if (rawUrl) {
                                    safeError = safeError.split(rawUrl).join(
                                        remoteMeta?.host
                                            ? `[redacted:${remoteMeta.host}]`
                                            : '[redacted]',
                                    );
                                    for (const line of rawUrl.split(/[\r\n]+/)) {
                                        const cleanLine = line.trim();
                                        if (cleanLine) {
                                            safeError = safeError
                                                .split(cleanLine)
                                                .join(
                                                    remoteMeta?.host
                                                        ? `[redacted:${remoteMeta.host}]`
                                                        : '[redacted]',
                                                );
                                        }
                                    }
                                }
                                safeError = safeError.replace(
                                    /https?:\/\/[^\s"'<>]+/gi,
                                    (matchedUrl) => {
                                        try {
                                            const u = new URL(matchedUrl);
                                            return `${u.protocol}//${u.host}/[redacted]`;
                                        } catch {
                                            return '[redacted-url]';
                                        }
                                    },
                                );
                            }
                            return {
                                name: sub.name,
                                displayName: sub.displayName || sub.name,
                                nodePrefix: getSubNodePrefix(sub),
                                excludeFilter: String(
                                    sub.excludeFilter || '',
                                ).trim(),
                                filteredOutCount: 0,
                                source: sub.source || 'remote',
                                ...(apiKey
                                    ? remoteMeta
                                        ? {
                                              host: remoteMeta.host,
                                              urlHash: remoteMeta.urlHash,
                                          }
                                        : {}
                                    : { url: sub.url || '' }),
                                status: 'error',
                                error: safeError,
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
                // 限定范围的 API 密钥不得迁移或读取其他出口的勾选。
                const nodeKeyMigrations = apiKey
                    ? {}
                    : migrateNodeSelections(
                          user.id,
                          subscriptions.map((s) => s.nodes),
                      );
                success(res, {
                    fetchedAt: Date.now(),
                    totalNodes,
                    subscriptions,
                    ...(Object.keys(nodeKeyMigrations).length && {
                        nodeKeyMigrations,
                    }),
                });
            } catch (err) {
                sendAuthError(res, err);
            }
        });
    });

    // Local subscription visual node parsing & lossless renaming
    $app.post('/auth/api/local-nodes/parse', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const auth = requireAuth(req, res, {
            targetType: 'sub',
            targetId: 'local-nodes/parse',
        });
        if (!auth) return;
        const { apiKey } = auth;
        if (apiKey) {
            const scope = apiKey.permissions?.subs;
            const actions = Array.isArray(scope?.actions) ? scope.actions : [];
            const hasScope =
                scope &&
                scope.mode !== 'none' &&
                (actions.includes('read') || actions.includes('write')) &&
                (scope.mode === 'all' ||
                    (Array.isArray(scope.names) && scope.names.length > 0));
            if (!hasScope) {
                sendApiKeyForbidden(
                    req,
                    res,
                    '当前 API 密钥无权解析本地节点',
                );
                return;
            }
        }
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
        const auth = requireAuth(req, res, {
            targetType: 'sub',
            targetId: 'local-nodes/rename',
        });
        if (!auth) return;
        const { apiKey } = auth;
        if (apiKey) {
            const scope = apiKey.permissions?.subs;
            const actions = Array.isArray(scope?.actions) ? scope.actions : [];
            const hasScope =
                scope &&
                scope.mode !== 'none' &&
                actions.includes('write') &&
                (scope.mode === 'all' ||
                    (Array.isArray(scope.names) && scope.names.length > 0));
            if (!hasScope) {
                sendApiKeyForbidden(
                    req,
                    res,
                    '当前 API 密钥无权重命名本地节点',
                );
                return;
            }
        }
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

    // Per-user API key audit log (session-only; register before /:id)
    $app.get('/auth/api/keys/audit', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const user = requireSession(req, res);
        if (!user) return;
        const logs = listApiKeyAuditLogs(user.id, {
            keyId: req.query?.keyId,
            limit: req.query?.limit,
        });
        success(res, logs);
    });

    // Scoped API key introspection (register /current before /:id)
    $app.get('/auth/api/keys/current', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const auth = requireAuth(req, res, {
            targetType: 'key',
            targetId: 'current',
        });
        if (!auth) return;
        const { user, apiKey } = auth;
        success(res, {
            authType: apiKey ? 'api_key' : 'session',
            user: {
                id: user.id,
                username: user.username,
                displayName: user.displayName,
                role: user.role,
            },
            apiKey,
        });
    });

    // Subscription content snapshot history & rollback (session-only)
    $app.get('/auth/api/sub-snapshots/:name', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const user = requireSession(req, res);
        if (!user) return;
        const subName = req.params.name;
        runWithUserContext(user.id, () => {
            const rawSubs = $.read(SUBS_KEY);
            const allSubs = Array.isArray(rawSubs) ? rawSubs : [];
            const sub = allSubs.find((s) => s?.name === subName);
            if (!sub) {
                failed(
                    res,
                    new ResourceNotFoundError(
                        'RESOURCE_NOT_FOUND',
                        `Subscription ${subName} does not exist!`,
                    ),
                    404,
                );
                return;
            }
            const currentContent =
                typeof sub.content === 'string' ? sub.content : '';
            success(res, {
                subName,
                current: {
                    contentHash: computeContentHash(currentContent),
                    contentLength: computeContentLength(currentContent),
                    nodeCount: countSubscriptionNodes(currentContent),
                    updatedAt: sub.updatedAt ?? null,
                },
                snapshots: listSubSnapshots(user.id, subName),
            });
        });
    });

    $app.post('/auth/api/sub-snapshots/:name/rollback', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const user = requireSession(req, res);
        if (!user) return;
        const subName = req.params.name;
        const snapshotId = String(req.body?.snapshotId || '').trim();
        if (!snapshotId) {
            failed(
                res,
                new RequestInvalidError(
                    'INVALID_SNAPSHOT_ID',
                    '请指定要回滚的快照 ID',
                ),
                400,
            );
            return;
        }
        runWithUserContext(user.id, () => {
            const rawSubs = $.read(SUBS_KEY);
            const allSubs = Array.isArray(rawSubs) ? rawSubs : [];
            const sub = allSubs.find((s) => s?.name === subName);
            if (!sub) {
                failed(
                    res,
                    new ResourceNotFoundError(
                        'RESOURCE_NOT_FOUND',
                        `Subscription ${subName} does not exist!`,
                    ),
                    404,
                );
                return;
            }
            const targetSnapshot = getSubSnapshotById(
                user.id,
                subName,
                snapshotId,
            );
            if (!targetSnapshot) {
                failed(
                    res,
                    new ResourceNotFoundError(
                        'SNAPSHOT_NOT_FOUND',
                        `快照 ${snapshotId} 不存在或已被轮转清理`,
                    ),
                    404,
                );
                return;
            }
            const prevContent =
                typeof sub.content === 'string' ? sub.content : '';
            saveSubSnapshot(user.id, subName, prevContent, {
                source: 'rollback',
                actor: user.username || '',
            });
            const restoredContent = String(targetSnapshot.content ?? '');
            const now = Date.now();
            sub.content = restoredContent;
            sub.updatedAt = now;
            $.write(allSubs, SUBS_KEY);
            const contentHash = computeContentHash(restoredContent);
            res.set('ETag', formatEtag(contentHash));
            success(res, {
                subName,
                rolledBackTo: snapshotId,
                updatedAt: now,
                nodeCount: countSubscriptionNodes(restoredContent),
                contentHash,
                contentLength: computeContentLength(restoredContent),
            });
        });
    });

    // Per-user scoped API key management (session-only)
    $app.route('/auth/api/keys')
        .get((req, res) => {
            res.set('Cache-Control', 'no-store');
            const user = requireSession(req, res);
            if (!user) return;
            success(res, listApiKeys(user.id));
        })
        .post((req, res) => {
            res.set('Cache-Control', 'no-store');
            const user = requireSession(req, res);
            if (!user) return;
            try {
                const scopes = getUserAllowedScopes(user.id);
                const created = createApiKey(user.id, req.body || {}, scopes);
                success(res, created, 201);
            } catch (err) {
                sendAuthError(res, err);
            }
        });

    $app.route('/auth/api/keys/:id')
        .patch((req, res) => {
            res.set('Cache-Control', 'no-store');
            const user = requireSession(req, res);
            if (!user) return;
            try {
                const scopes = getUserAllowedScopes(user.id);
                const updated = updateApiKey(
                    user.id,
                    req.params.id,
                    req.body || {},
                    scopes,
                );
                success(res, updated);
            } catch (err) {
                sendAuthError(res, err);
            }
        })
        .delete((req, res) => {
            res.set('Cache-Control', 'no-store');
            const user = requireSession(req, res);
            if (!user) return;
            try {
                const removed = deleteApiKey(user.id, req.params.id);
                success(res, removed);
            } catch (err) {
                sendAuthError(res, err);
            }
        });

    // Unified subscription link management
    $app.route('/auth/api/links')
        .get((req, res) => {
            const auth = requireAuth(req, res, {
                targetType: 'link',
                targetId: '*',
            });
            if (!auth) return;
            const { user, apiKey } = auth;
            if (apiKey && !canApiKeyAccessLinksList(apiKey)) {
                sendApiKeyForbidden(
                    req,
                    res,
                    '当前 API 密钥无权读取统一出口列表',
                );
                return;
            }
            const links = listCustomLinks(user.id);
            success(res, apiKey ? filterLinksForApiKey(apiKey, links) : links);
        })
        .post((req, res) => {
            const auth = requireAuth(req, res, {
                targetType: 'link',
                targetId: '*',
            });
            if (!auth) return;
            const { user, apiKey } = auth;
            if (apiKey && !canApiKeyAccessLink(apiKey, null, 'create')) {
                sendApiKeyForbidden(req, res, '当前 API 密钥无权创建统一出口');
                return;
            }
            try {
                const link = createCustomLink(user.id, req.body || {});
                if (req._subStoreApiAudit) {
                    req._subStoreApiAudit.targetId = link.id;
                }
                success(res, link, 201);
            } catch (err) {
                sendAuthError(res, err);
            }
        });

    $app.route('/auth/api/links/:id')
        .get((req, res) => {
            const auth = requireAuth(req, res, {
                targetType: 'link',
                targetId: req.params.id,
            });
            if (!auth) return;
            const { user, apiKey } = auth;
            if (
                apiKey &&
                !canApiKeyAccessLink(apiKey, req.params.id, 'read')
            ) {
                sendApiKeyForbidden(req, res, '当前 API 密钥无权查看该统一出口');
                return;
            }
            const link = listCustomLinks(user.id).find(
                (item) => item.id === req.params.id,
            );
            if (!link) {
                failed(
                    res,
                    new ResourceNotFoundError(
                        'LINK_NOT_FOUND',
                        '统一订阅链接不存在',
                    ),
                    404,
                );
                return;
            }
            success(res, link);
        })
        .patch((req, res) => {
            const auth = requireAuth(req, res, {
                targetType: 'link',
                targetId: req.params.id,
            });
            if (!auth) return;
            const { user, apiKey } = auth;
            if (
                apiKey &&
                !canApiKeyAccessLink(apiKey, req.params.id, 'write')
            ) {
                sendApiKeyForbidden(req, res, '当前 API 密钥无权修改该统一出口');
                return;
            }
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
            const auth = requireAuth(req, res, {
                targetType: 'link',
                targetId: req.params.id,
            });
            if (!auth) return;
            const { user, apiKey } = auth;
            if (
                apiKey &&
                !canApiKeyAccessLink(apiKey, req.params.id, 'delete')
            ) {
                sendApiKeyForbidden(req, res, '当前 API 密钥无权删除该统一出口');
                return;
            }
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
