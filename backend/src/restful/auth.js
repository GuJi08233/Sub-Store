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
    authenticateUser,
    buildClearSessionCookieHeader,
    buildSessionCookieHeader,
    changeOwnPassword,
    checkLoginRateLimit,
    clearLoginFailures,
    createCustomLink,
    createUser,
    deleteCustomLink,
    deleteUser,
    getClientIp,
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
import {
    renderAccountPage,
    renderAdminPage,
    renderLoginPage,
    renderSetupPage,
} from '@/utils/auth-ui';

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

async function handleUnifiedSubscription(req, res, next) {
    const resolved = resolveCustomLinkByToken(req.params.token, {
        recordAccess: true,
    });
    if (!resolved) {
        res.status(404).send('Subscription link not found or expired');
        return;
    }

    const { link, owner } = resolved;
    const linkQuery = parseLinkQueryString(link.query);
    const mergedQuery = {
        ...linkQuery,
        ...(req.query || {}),
    };
    const effectiveTarget =
        req.params.target ||
        req.query?.target ||
        req.query?.platform ||
        link.target ||
        '';

    if (link.sourceType === 'all') {
        const platform =
            effectiveTarget ||
            getPlatformFromHeaders(req.headers) ||
            'JSON';

        return runWithUserContext(owner.id, async () => {
            try {
                const allSubs = $.read(SUBS_KEY) || [];
                const subNames = Array.isArray(allSubs)
                    ? allSubs.map((s) => s.name).filter(Boolean)
                    : [];

                let output;
                if (subNames.length === 0) {
                    output = ProxyUtils.produce([], platform);
                } else {
                    const prettyYaml =
                        mergedQuery.prettyYaml ?? mergedQuery['pretty-yaml'];
                    output = await produceArtifact({
                        type: 'collection',
                        collection: {
                            name: link.name || 'unified',
                            subscriptions: subNames,
                            process: [],
                            ignoreFailedRemoteSub: true,
                        },
                        platform,
                        ignoreFailedRemoteSub:
                            mergedQuery.ignoreFailedRemoteSub ?? true,
                        produceType: mergedQuery.produceType,
                        produceOpts: {
                            'include-unsupported-proxy':
                                mergedQuery.includeUnsupportedProxy,
                            prettyYaml,
                        },
                        proxy: mergedQuery.proxy,
                        noCache: mergedQuery.noCache,
                        noFlow: mergedQuery.noFlow,
                        ua: req.headers['user-agent'] || req.headers['User-Agent'],
                    });
                }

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
                !req.query.redirect.startsWith('//')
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

    $app.post('/auth/api/login', (req, res) => {
        const ip = getClientIp(req);
        const rate = checkLoginRateLimit(ip);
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
            const user = authenticateUser(req.body || {});
            clearLoginFailures(ip);
            res.set('Set-Cookie', buildSessionCookieHeader(user, req));
            success(res, { user });
        } catch (err) {
            if (err?.statusCode === 401) {
                recordLoginFailure(ip);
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
