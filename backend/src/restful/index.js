import { Base64 } from 'js-base64';
import _ from 'lodash';
import express from '@/vendor/express';
import $ from '@/core/app';
import migrate from '@/utils/migration';
import download, { downloadFile } from '@/utils/download';
import {
    syncArtifacts,
    produceArtifact,
    syncArtifactItem,
} from '@/restful/sync';
import { gistBackupAction } from '@/restful/miscs';
import { SETTINGS_KEY } from '@/constants';
import { startArtifactCronJobs } from '@/utils/artifact-cron';
import { createFrontendStaticMiddleware } from '@/utils/frontend-static';

import registerSubscriptionRoutes from './subscriptions';
import registerCollectionRoutes from './collections';
import registerArtifactRoutes from './artifacts';
import registerFileRoutes from './file';
import registerTokenRoutes from './token';
import registerArchiveRoutes from './archives';
import registerModuleRoutes from './module';
import registerSyncRoutes from './sync';
import registerDownloadRoutes from './download';
import registerSettingRoutes from './settings';
import registerPreviewRoutes from './preview';
import registerSortingRoutes from './sort';
import registerMiscRoutes from './miscs';
import registerNodeInfoRoutes from './node-info';
import registerParserRoutes from './parser';
import registerLogRoutes from './logs';
import registerAgeRoutes from './age';
import registerAuthRoutes from './auth';
import { consumeShareToken } from './token';
import { AGE_PUBLIC_KEY } from '@/utils/age';
import {
    canApiKeyAccessSub,
    canApiKeyAccessSubsList,
    extractApiKeyFromRequest,
    findShareTokenOwner,
    findUserBySubKey,
    hasForbiddenPublicQueryOverride,
    isAuthEnabled,
    isInitialized,
    listUsers,
    verifySessionCookie,
} from '@/utils/auth';
import { enforceApiKeyGuard } from '@/utils/api-key-guard';
import { injectFrontendAuthBootstrap } from '@/utils/auth-ui';
import { runWithUserContext } from '@/utils/user-store';
import { startTelegramAlertScheduler } from '@/utils/telegram-notify';
import getFs from '@/runtime/fs';
import getPath from '@/runtime/path';

export function stripBackendPath(url, backendPath) {
    return (backendPath === '/' ? url : url.replace(backendPath, '')) || '/';
}

export function matchesBackendPath(path, backendPath, merge) {
    if (backendPath !== '/') return path.startsWith(backendPath);
    return (
        /^\/(api|download|share)(\/|$)/.test(path) &&
        (!merge || !path.startsWith('/share/'))
    );
}

export function stripUserSubKeyPrefix(url, rawSubKey) {
    const prefix = `/u/${rawSubKey}`;
    const next = url.startsWith(prefix) ? url.slice(prefix.length) : url;
    if (!next || next.startsWith('?')) {
        return `/${next}`;
    }
    return next;
}

export default function serve() {
    let port;
    let host;
    const authEnabled = $.env.isNode && isAuthEnabled();
    if ($.env.isNode) {
        port = eval('process.env.SUB_STORE_BACKEND_API_PORT') || 3000;
        host = eval('process.env.SUB_STORE_BACKEND_API_HOST') || '::';
    }
    const $app = express({ substore: $, port, host });
    if ($.env.isNode) {
        const be_merge = eval('process.env.SUB_STORE_BACKEND_MERGE');
        const be_prefix = eval('process.env.SUB_STORE_BACKEND_PREFIX');
        const fe_be_path = eval('process.env.SUB_STORE_FRONTEND_BACKEND_PATH');
        const fe_path = eval('process.env.SUB_STORE_FRONTEND_PATH');
        if (authEnabled) {
            $.info('[AUTH] Multi-user authentication mode is [ON].');
            registerAuthRoutes($app);
            const authFrontend = fe_path
                ? createFrontendStaticMiddleware(fe_path, '/index.html', {
                      onBeforeIndexFallback(req, res) {
                          if (!isInitialized()) {
                              res.redirect('/auth/setup');
                              return true;
                          }
                          const sessionUser = verifySessionCookie(
                              req.headers?.cookie,
                          );
                          if (!sessionUser) {
                              const redirect = encodeURIComponent(
                                  req.originalUrl || '/',
                              );
                              res.redirect(`/auth/login?redirect=${redirect}`);
                              return true;
                          }
                          req._subStoreSessionUser = sessionUser;
                          return false;
                      },
                      transformIndexHtml(html, req) {
                          return injectFrontendAuthBootstrap(
                              html,
                              req._subStoreSessionUser,
                          );
                      },
                  })
                : null;

            $app.use((req, res, next) => {
                if (req._subStoreUnifiedBypass) {
                    next();
                    return;
                }
                if (req.path.startsWith('/auth/')) {
                    res.status(404).end();
                    return;
                }

                const userPrefixMatch = req.path.match(/^\/u\/([^/]+)(\/.*)?$/);
                if (userPrefixMatch) {
                    let subKey;
                    try {
                        subKey = decodeURIComponent(userPrefixMatch[1]);
                    } catch {
                        res.status(404).end();
                        return;
                    }
                    const owner = findUserBySubKey(subKey);
                    if (!owner) {
                        res.status(404).end();
                        return;
                    }

                    const strippedPath = userPrefixMatch[2] || '/';
                    let decodedStrippedPath = strippedPath;
                    try {
                        decodedStrippedPath = decodeURIComponent(strippedPath);
                    } catch {
                        res.status(404).end();
                        return;
                    }
                    if (
                        /(?:^|\/)\.\.(?:\/|$)/.test(strippedPath) ||
                        /(?:^|\/)\.\.(?:\/|$)/.test(decodedStrippedPath)
                    ) {
                        res.status(404).end();
                        return;
                    }
                    const strippedUrl = stripUserSubKeyPrefix(
                        req.url,
                        userPrefixMatch[1],
                    );
                    const isGet = req.method?.toUpperCase() === 'GET';
                    const isFileDownload =
                        isGet && /^\/api\/file\/[^/]+$/.test(strippedPath);
                    const isSubDownload =
                        isGet && strippedPath.startsWith('/download/');

                    if (isSubDownload || isFileDownload) {
                        const sessionUser = verifySessionCookie(
                            req.headers?.cookie,
                        );
                        const isOwnerSession =
                            sessionUser && sessionUser.id === owner.id;
                        if (
                            !isOwnerSession &&
                            hasForbiddenPublicQueryOverride(req.query)
                        ) {
                            res.status(401).json({
                                status: 'failed',
                                error: {
                                    code: 'UNAUTHORIZED',
                                    message: '请先登录',
                                },
                            });
                            return;
                        }
                        req.url = strippedUrl;
                        runWithUserContext(owner.id, () => next());
                        return;
                    }

                    if (strippedPath.startsWith('/api/')) {
                        const apiKeyHeader = extractApiKeyFromRequest(req);
                        if (apiKeyHeader.presented) {
                            const guard = enforceApiKeyGuard(req, res, {
                                checkRateLimit: false,
                                recordUsage: false,
                                targetType: 'other',
                                targetId: strippedPath,
                            });
                            if (!guard.ok) return;
                            if (req._subStoreApiAudit) {
                                req._subStoreApiAudit.errorCode =
                                    'API_KEY_FORBIDDEN';
                            }
                            res.status(403).json({
                                status: 'failed',
                                error: {
                                    code: 'API_KEY_FORBIDDEN',
                                    message:
                                        'API 密钥请直接调用 /api/... 或 /auth/api/... 接口，无需 /u/ 前缀',
                                },
                            });
                            return;
                        }
                        const sessionUser = verifySessionCookie(
                            req.headers?.cookie,
                        );
                        if (!sessionUser || sessionUser.id !== owner.id) {
                            res.status(401).json({
                                status: 'failed',
                                error: {
                                    code: 'UNAUTHORIZED',
                                    message: '请先登录或切换至对应账号',
                                },
                            });
                            return;
                        }
                        req.url = strippedUrl;
                        req.query.share = 'true';
                        runWithUserContext(owner.id, () => next());
                        return;
                    }

                    res.status(404).end();
                    return;
                }

                if (req.path.startsWith('/share/')) {
                    if (req.method.toLowerCase() !== 'get') {
                        res.status(405).send('Method not allowed');
                        return;
                    }
                    const pathname =
                        decodeURIComponent(
                            req._parsedUrl?.pathname || req.path,
                        ) || '/';
                    const shareMatch = pathname.match(
                        /^\/share\/([^/]+)\/([^/]+)/,
                    );
                    const ownerInfo = findShareTokenOwner({
                        token: req.query?.token,
                        pathname,
                        type: shareMatch?.[1],
                        name: shareMatch?.[2],
                    });
                    if (!ownerInfo) {
                        res.status(404).end();
                        return;
                    }
                    runWithUserContext(ownerInfo.userId, () => {
                        const token = consumeShareToken({
                            token: req.query?.token,
                            pathname,
                        });
                        if (!token) {
                            res.status(404).end();
                            return;
                        }
                        req.subStoreShareToken = token;
                        if (token[AGE_PUBLIC_KEY]) {
                            req.headers['x-sub-store-share-age-public-key'] =
                                token[AGE_PUBLIC_KEY];
                        }
                        next();
                    });
                    return;
                }

                if (matchesBackendPath(req.path, '/', false)) {
                    const apiKeyHeader = extractApiKeyFromRequest(req);
                    if (apiKeyHeader.presented) {
                        const reqPath =
                            req.path.length > 1 && req.path.endsWith('/')
                                ? req.path.slice(0, -1)
                                : req.path;
                        const method = String(req.method || 'GET').toUpperCase();

                        const decodeSegment = (rawSeg) => {
                            try {
                                return decodeURIComponent(rawSeg);
                            } catch {
                                return null;
                            }
                        };

                        // Resolve audit target metadata before running guard
                        let targetType = 'other';
                        let targetId = reqPath;
                        const nodesDeleteMatch = reqPath.match(
                            /^\/api\/sub\/([^/]+)\/nodes\/delete$/,
                        );
                        const nodesMatch = reqPath.match(
                            /^\/api\/sub\/([^/]+)\/nodes$/,
                        );
                        const flowMatch = reqPath.match(
                            /^\/api\/sub\/flow\/([^/]+)$/,
                        );
                        const subMatch = reqPath.match(
                            /^\/api\/sub\/([^/]+)$/,
                        );
                        const dlMatch = reqPath.match(
                            /^\/download\/([^/]+)(?:\/([^/]+))?$/,
                        );
                        if (reqPath === '/api/subs') {
                            targetType = 'sub';
                            targetId = '*';
                        } else if (nodesDeleteMatch) {
                            targetType = 'sub';
                            targetId =
                                decodeSegment(nodesDeleteMatch[1]) ||
                                nodesDeleteMatch[1];
                        } else if (nodesMatch) {
                            targetType = 'sub';
                            targetId = decodeSegment(nodesMatch[1]) || nodesMatch[1];
                        } else if (flowMatch) {
                            targetType = 'sub';
                            targetId = decodeSegment(flowMatch[1]) || flowMatch[1];
                        } else if (subMatch) {
                            targetType = 'sub';
                            targetId = decodeSegment(subMatch[1]) || subMatch[1];
                        } else if (dlMatch) {
                            targetType = 'sub';
                            targetId = decodeSegment(dlMatch[1]) || dlMatch[1];
                        }

                        const guard = enforceApiKeyGuard(req, res, {
                            checkRateLimit: true,
                            recordUsage: true,
                            targetType,
                            targetId,
                        });
                        if (!guard.ok) return;

                        const { apiKey, user } = guard;
                        const deny = (
                            message = '当前 API 密钥无权访问该接口',
                            status = 403,
                            code = 'API_KEY_FORBIDDEN',
                        ) => {
                            if (req._subStoreApiAudit) {
                                req._subStoreApiAudit.errorCode = code;
                            }
                            res.status(status).json({
                                status: 'failed',
                                error: { code, message },
                            });
                        };

                        let allowed = false;
                        if (reqPath === '/api/subs') {
                            if (method === 'GET') {
                                allowed = canApiKeyAccessSubsList(apiKey);
                            } else if (method === 'POST') {
                                allowed = canApiKeyAccessSub(
                                    apiKey,
                                    null,
                                    'create',
                                );
                            } else if (method === 'PUT') {
                                const subScope = apiKey.permissions?.subs;
                                const actions = Array.isArray(subScope?.actions)
                                    ? subScope.actions
                                    : [];
                                allowed =
                                    subScope?.mode === 'all' &&
                                    actions.includes('write') &&
                                    actions.includes('create') &&
                                    actions.includes('delete');
                            }
                        } else if (nodesDeleteMatch && method === 'POST') {
                            const subName = decodeSegment(nodesDeleteMatch[1]);
                            if (subName === null) {
                                deny('无效的订阅名称', 400, 'INVALID_SUB_NAME');
                                return;
                            }
                            allowed = canApiKeyAccessSub(
                                apiKey,
                                subName,
                                'write',
                            );
                        } else if (
                            nodesMatch &&
                            (method === 'POST' || method === 'DELETE')
                        ) {
                            const subName = decodeSegment(nodesMatch[1]);
                            if (subName === null) {
                                deny('无效的订阅名称', 400, 'INVALID_SUB_NAME');
                                return;
                            }
                            allowed = canApiKeyAccessSub(
                                apiKey,
                                subName,
                                'write',
                            );
                        } else if (flowMatch && method === 'GET') {
                            const subName = decodeSegment(flowMatch[1]);
                            if (subName === null) {
                                deny('无效的订阅名称', 400, 'INVALID_SUB_NAME');
                                return;
                            }
                            if (
                                req.query?.url !== undefined &&
                                req.query.url !== ''
                            ) {
                                deny('API 密钥不允许覆盖流量查询 URL');
                                return;
                            }
                            allowed = canApiKeyAccessSub(
                                apiKey,
                                subName,
                                'read',
                            );
                        } else if (subMatch) {
                            const subName = decodeSegment(subMatch[1]);
                            if (subName === null) {
                                deny('无效的订阅名称', 400, 'INVALID_SUB_NAME');
                                return;
                            }
                            if (method === 'GET') {
                                allowed = canApiKeyAccessSub(
                                    apiKey,
                                    subName,
                                    'read',
                                );
                            } else if (method === 'PATCH') {
                                allowed = canApiKeyAccessSub(
                                    apiKey,
                                    subName,
                                    'write',
                                );
                            } else if (method === 'DELETE') {
                                allowed = canApiKeyAccessSub(
                                    apiKey,
                                    subName,
                                    'delete',
                                );
                            }
                        } else if (dlMatch && method === 'GET') {
                            const subName = decodeSegment(dlMatch[1]);
                            if (subName === null) {
                                deny('无效的订阅名称', 400, 'INVALID_SUB_NAME');
                                return;
                            }
                            if (subName === 'collection') {
                                deny('当前 API 密钥无权访问组合订阅');
                                return;
                            }
                            if (hasForbiddenPublicQueryOverride(req.query)) {
                                deny(
                                    'API 密钥下载订阅不允许覆盖来源、代理或脚本参数',
                                    400,
                                    'UNSUPPORTED_PUBLIC_QUERY_OVERRIDE',
                                );
                                return;
                            }
                            allowed = canApiKeyAccessSub(
                                apiKey,
                                subName,
                                'read',
                            );
                        }

                        if (!allowed) {
                            deny();
                            return;
                        }

                        req._subStoreApiKey = apiKey;
                        req._subStoreUser = user;
                        if (reqPath.startsWith('/api/')) {
                            req.query.share = 'true';
                        }
                        runWithUserContext(user.id, () => next());
                        return;
                    }

                    const sessionUser = verifySessionCookie(
                        req.headers?.cookie,
                    );
                    if (!sessionUser) {
                        res.status(401).json({
                            status: 'failed',
                            error: {
                                code: 'UNAUTHORIZED',
                                message: '请先登录',
                            },
                        });
                        return;
                    }
                    if (req.path.startsWith('/api/')) {
                        req.query.share = 'true';
                    }
                    runWithUserContext(sessionUser.id, () => next());
                    return;
                }

                if (authFrontend) {
                    authFrontend(req, res, next);
                    return;
                }

                if (req.path === '/') {
                    if (!isInitialized()) {
                        res.redirect('/auth/setup');
                        return;
                    }
                    const sessionUser = verifySessionCookie(
                        req.headers?.cookie,
                    );
                    if (!sessionUser) {
                        res.redirect('/auth/login');
                        return;
                    }
                    runWithUserContext(sessionUser.id, () => next());
                    return;
                }

                res.status(404).end();
            });
        } else {
        const mergedFrontend =
            be_merge && fe_path
                ? createFrontendStaticMiddleware(fe_path, '/index.html')
                : null;
        if (be_prefix || be_merge) {
            if (!fe_be_path?.startsWith('/')) {
                throw new Error(
                    'SUB_STORE_FRONTEND_BACKEND_PATH must be set and start with "/" when SUB_STORE_BACKEND_PREFIX or SUB_STORE_BACKEND_MERGE is enabled',
                );
            }
            if (be_merge) {
                $.info(`[BACKEND] MERGE mode is [ON].`);
                $.info(`[BACKEND && FRONTEND] ${host}:${port}`);
            }
            $.info(
                `[BACKEND PREFIX] ${host}:${port}${
                    fe_be_path === '/' ? '' : fe_be_path
                }`,
            );
            $app.use((req, res, next) => {
                if (matchesBackendPath(req.path, fe_be_path, be_merge)) {
                    req.url = stripBackendPath(req.url, fe_be_path);
                    if (be_merge && req.url.startsWith('/api/')) {
                        req.query['share'] = 'true';
                    }
                    next();
                    return;
                }
                const pathname =
                    decodeURIComponent(req._parsedUrl.pathname) || '/';
                if (
                    be_merge &&
                    req.path.startsWith('/share/') &&
                    req.query.token
                ) {
                    if (req.method.toLowerCase() !== 'get') {
                        res.status(405).send('Method not allowed');
                        return;
                    }
                    const token = consumeShareToken({
                        token: req.query.token,
                        pathname,
                    });
                    if (token) {
                        req.subStoreShareToken = token;
                        next();
                        return;
                    } else {
                        const settings = $.read(SETTINGS_KEY) || {};
                        if (settings?.appearanceSetting?.invalidShareFakeNode) {
                            req.query._fakeNode = true;
                            req.url = req.url.replace(
                                /\/share\/.*?\//,
                                '/share/sub/',
                            );
                            next();
                            return;
                        }
                    }
                }
                const isBackendRoute = matchesBackendPath(req.path, '/', false);
                if (mergedFrontend && !isBackendRoute) {
                    mergedFrontend(req, res, next);
                    return;
                }
                res.status(404).end();
                return;
            });
        }
        }
    }
    // register routes
    registerCollectionRoutes($app);
    registerSubscriptionRoutes($app);
    registerDownloadRoutes($app);
    registerPreviewRoutes($app);
    registerSortingRoutes($app);
    registerSettingRoutes($app);
    registerArtifactRoutes($app);
    registerFileRoutes($app);
    registerTokenRoutes($app);
    registerArchiveRoutes($app);
    registerModuleRoutes($app);
    registerSyncRoutes($app);
    registerNodeInfoRoutes($app);
    registerMiscRoutes($app);
    registerParserRoutes($app);
    registerLogRoutes($app);
    registerAgeRoutes($app);

    $app.start();

    if ($.env.isNode) {
        if (authEnabled) {
            listUsers()
                .filter((u) => !u.disabled)
                .forEach((u) => {
                    runWithUserContext(u.id, () =>
                        startArtifactCronJobs(syncArtifactItem),
                    );
                });
            startTelegramAlertScheduler({
                listActiveUsers: () => listUsers().filter((u) => !u.disabled),
            });
        } else {
            startArtifactCronJobs(syncArtifactItem);
        }

        const runForActiveUsers = async (task) => {
            if (!authEnabled) {
                await task();
                return;
            }
            const users = listUsers().filter((u) => !u.disabled);
            for (const user of users) {
                await runWithUserContext(user.id, () => task(user));
            }
        };

        // Deprecated: SUB_STORE_BACKEND_CRON, SUB_STORE_CRON
        const backend_sync_cron = eval(
            'process.env.SUB_STORE_BACKEND_SYNC_CRON',
        );

        if (backend_sync_cron) {
            $.info(`[SYNC CRON] ${backend_sync_cron} enabled`);
            const { CronJob } = eval(`require("cron")`);
            new CronJob(
                backend_sync_cron,
                async function () {
                    try {
                        $.info(`[SYNC CRON] ${backend_sync_cron} started`);
                        await runForActiveUsers(() =>
                            syncArtifacts({ skipCronArtifacts: true }),
                        );
                        $.info(`[SYNC CRON] ${backend_sync_cron} finished`);
                    } catch (e) {
                        $.error(
                            `[SYNC CRON] ${backend_sync_cron} error: ${
                                e.message ?? e
                            }`,
                        );
                    }
                }, // onTick
                null, // onComplete
                true, // start
                // 'Asia/Shanghai' // timeZone
            );
        } else {
            if (eval('process.env.SUB_STORE_BACKEND_CRON')) {
                $.error(
                    `[SYNC CRON] SUB_STORE_BACKEND_CRON 已弃用, 请使用 SUB_STORE_BACKEND_SYNC_CRON`,
                );
            }
            if (eval('process.env.SUB_STORE_CRON')) {
                $.error(
                    `[SYNC CRON] SUB_STORE_CRON 已弃用, 请使用 SUB_STORE_BACKEND_SYNC_CRON`,
                );
            }
        }
        // 格式: 0 */2 * * *,sub,a;0 */3 * * *,col,b
        // 每 2 小时处理一次单条订阅 a, 每 3 小时处理一次组合订阅 b
        const produce_cron = eval('process.env.SUB_STORE_PRODUCE_CRON');
        if (produce_cron) {
            $.info(`[PRODUCE CRON] ${produce_cron} enabled`);
            const { CronJob } = eval(`require("cron")`);
            produce_cron
                .split(/\s*;\s*/)
                .map((item) => item.trim())
                .filter((item) => item.length > 0)
                .forEach((item) => {
                    const [cron, type, name] = item.split(/\s*,\s*/);
                    $.info(`[PRODUCE CRON] ${type} ${name} ${cron} scheduled`);
                    new CronJob(
                        cron.trim(),
                        async function () {
                            try {
                                $.info(
                                    `[PRODUCE CRON] ${type} ${name} ${cron} started`,
                                );
                                await produceArtifact({ type, name });
                                $.info(
                                    `[PRODUCE CRON] ${type} ${name} ${cron} finished`,
                                );
                            } catch (e) {
                                $.error(
                                    `[PRODUCE CRON] ${type} ${name} ${cron} error: ${
                                        e.message ?? e
                                    }`,
                                );
                            }
                        }, // onTick
                        null, // onComplete
                        true, // start
                        // 'Asia/Shanghai' // timeZone
                    );
                });
        }
        const backend_download_cron = eval(
            'process.env.SUB_STORE_BACKEND_DOWNLOAD_CRON',
        );
        if (backend_download_cron) {
            $.info(`[DOWNLOAD CRON] ${backend_download_cron} enabled`);
            const { CronJob } = eval(`require("cron")`);
            new CronJob(
                backend_download_cron,
                async function () {
                    try {
                        $.info(
                            `[DOWNLOAD CRON] ${backend_download_cron} started`,
                        );
                        await runForActiveUsers(async () => {
                            const settings = $.read(SETTINGS_KEY) || {};
                            if (authEnabled && !settings?.gistToken) return;
                            await gistBackupAction('download');
                        });
                        $.info(
                            `[DOWNLOAD CRON] ${backend_download_cron} finished`,
                        );
                    } catch (e) {
                        $.error(
                            `[DOWNLOAD CRON] ${backend_download_cron} error: ${
                                e.message ?? e
                            }`,
                        );
                    }
                }, // onTick
                null, // onComplete
                true, // start
                // 'Asia/Shanghai' // timeZone
            );
        }
        const backend_upload_cron = eval(
            'process.env.SUB_STORE_BACKEND_UPLOAD_CRON',
        );
        if (backend_upload_cron) {
            $.info(`[UPLOAD CRON] ${backend_upload_cron} enabled`);
            const { CronJob } = eval(`require("cron")`);
            new CronJob(
                backend_upload_cron,
                async function () {
                    try {
                        $.info(`[UPLOAD CRON] ${backend_upload_cron} started`);
                        await runForActiveUsers(async () => {
                            const settings = $.read(SETTINGS_KEY) || {};
                            if (authEnabled && !settings?.gistToken) return;
                            await gistBackupAction('upload');
                        });
                        $.info(`[UPLOAD CRON] ${backend_upload_cron} finished`);
                    } catch (e) {
                        $.error(
                            `[UPLOAD CRON] ${backend_upload_cron} error: ${
                                e.message ?? e
                            }`,
                        );
                    }
                }, // onTick
                null, // onComplete
                true, // start
                // 'Asia/Shanghai' // timeZone
            );
        }
        const mmdb_cron = eval('process.env.SUB_STORE_MMDB_CRON');
        const countryFile = eval('process.env.SUB_STORE_MMDB_COUNTRY_PATH');
        const countryUrl = eval('process.env.SUB_STORE_MMDB_COUNTRY_URL');
        const asnFile = eval('process.env.SUB_STORE_MMDB_ASN_PATH');
        const asnUrl = eval('process.env.SUB_STORE_MMDB_ASN_URL');
        if (mmdb_cron && ((countryFile && countryUrl) || (asnFile && asnUrl))) {
            $.info(`[MMDB CRON] ${mmdb_cron} enabled`);
            const { CronJob } = eval(`require("cron")`);
            new CronJob(
                mmdb_cron,
                async function () {
                    try {
                        $.info(`[MMDB CRON] ${mmdb_cron} started`);
                        if (countryFile && countryUrl) {
                            try {
                                $.info(
                                    `[MMDB CRON] downloading ${countryUrl} to ${countryFile}`,
                                );
                                await downloadFile(countryUrl, countryFile);
                            } catch (e) {
                                $.error(
                                    `[MMDB CRON] ${countryUrl} download failed: ${
                                        e.message ?? e
                                    }`,
                                );
                            }
                        }
                        if (asnFile && asnUrl) {
                            try {
                                $.info(
                                    `[MMDB CRON] downloading ${asnUrl} to ${asnFile}`,
                                );
                                await downloadFile(asnUrl, asnFile);
                            } catch (e) {
                                $.error(
                                    `[MMDB CRON] ${asnUrl} download failed: ${
                                        e.message ?? e
                                    }`,
                                );
                            }
                        }

                        $.info(`[MMDB CRON] ${mmdb_cron} finished`);
                    } catch (e) {
                        $.error(
                            `[MMDB CRON] ${mmdb_cron} error: ${e.message ?? e}`,
                        );
                    }
                }, // onTick
                null, // onComplete
                true, // start
                // 'Asia/Shanghai' // timeZone
            );
        }
        const path = getPath();
        const fs = getFs();
        const data_url = eval('process.env.SUB_STORE_DATA_URL');
        const data_url_post = eval('process.env.SUB_STORE_DATA_URL_POST');
        const fe_be_path = eval('process.env.SUB_STORE_FRONTEND_BACKEND_PATH');
        const fe_port = eval('process.env.SUB_STORE_FRONTEND_PORT') || 3001;
        const fe_host =
            eval('process.env.SUB_STORE_FRONTEND_HOST') || host || '::';
        const fe_path = eval('process.env.SUB_STORE_FRONTEND_PATH');
        const fe_abs_path = path.resolve(
            fe_path || path.join(__dirname, 'frontend'),
        );
        const be_merge = eval('process.env.SUB_STORE_BACKEND_MERGE');
        if (fe_path && !be_merge && !authEnabled) {
            try {
                fs.accessSync(path.join(fe_abs_path, 'index.html'));
            } catch (e) {
                $.error(
                    `[FRONTEND] index.html file not found in ${fe_abs_path}`,
                );
            }

            const express_ = eval(`require("express")`);
            const history = eval(`require("connect-history-api-fallback")`);
            const { createProxyMiddleware } = eval(
                `require("http-proxy-middleware")`,
            );

            const app = express_();

            const staticFileMiddleware =
                createFrontendStaticMiddleware(fe_path);

            let be_api = '/api/';
            let be_download = '/download/';
            let be_share = '/share/';
            let be_download_rewrite = '';
            let be_api_rewrite = '';
            let be_share_rewrite = `${be_share}:type/:name`;
            let prefix = eval('process.env.SUB_STORE_BACKEND_PREFIX')
                ? fe_be_path
                : '';
            if (fe_be_path) {
                if (!fe_be_path.startsWith('/')) {
                    throw new Error(
                        'SUB_STORE_FRONTEND_BACKEND_PATH must start with "/"',
                    );
                }
                be_api_rewrite = `${
                    fe_be_path === '/' ? '' : fe_be_path
                }${be_api}`;
                be_download_rewrite = `${
                    fe_be_path === '/' ? '' : fe_be_path
                }${be_download}`;

                app.use(
                    be_share_rewrite,
                    createProxyMiddleware({
                        target: `http://127.0.0.1:${port}${prefix}`,
                        changeOrigin: true,
                        pathRewrite: async (path, req) => {
                            if (req.method.toLowerCase() !== 'get')
                                throw new Error('Method not allowed');
                            const token = consumeShareToken({
                                token: req.query.token,
                                type: req.params.type,
                                name: req.params.name,
                            });
                            if (!token) {
                                const settings = $.read(SETTINGS_KEY) || {};
                                if (
                                    settings?.appearanceSetting
                                        ?.invalidShareFakeNode
                                ) {
                                    return req.originalUrl
                                        .replace(
                                            /\/share\/.*?\//,
                                            '/share/sub/',
                                        )
                                        .replace('?', '?_fakeNode=true&');
                                } else {
                                    return '/404';
                                }
                            }
                            if (token?.[AGE_PUBLIC_KEY]) {
                                req.headers[
                                    'x-sub-store-share-age-public-key'
                                ] = token[AGE_PUBLIC_KEY];
                            }
                            return req.originalUrl;
                        },
                    }),
                );
                app.use(
                    be_api_rewrite,
                    createProxyMiddleware({
                        target: `http://127.0.0.1:${port}${prefix}${be_api}`,
                        pathRewrite: async (path) => {
                            return path.includes('?')
                                ? `${path}&share=true`
                                : `${path}?share=true`;
                        },
                    }),
                );
                app.use(
                    be_download_rewrite,
                    createProxyMiddleware({
                        target: `http://127.0.0.1:${port}${prefix}${be_download}`,
                        changeOrigin: true,
                    }),
                );
            }

            app.use(staticFileMiddleware);
            app.use(
                history({
                    disableDotRule: true,
                    verbose: false,
                }),
            );
            app.use(staticFileMiddleware);

            const listener = app.listen(fe_port, fe_host, () => {
                const { address: fe_address, port: fe_port } =
                    listener.address();
                $.info(`[FRONTEND] ${fe_address}:${fe_port}`);
                if (fe_be_path) {
                    $.info(
                        `[FRONTEND -> BACKEND] ${fe_address}:${fe_port}${be_api_rewrite} -> ${host}:${port}${prefix}${be_api}`,
                    );
                    $.info(
                        `[FRONTEND -> BACKEND] ${fe_address}:${fe_port}${be_download_rewrite} -> ${host}:${port}${prefix}${be_download}`,
                    );
                    $.info(
                        `[SHARE BACKEND] ${fe_address}:${fe_port}${be_share_rewrite}`,
                    );
                }
            });
        }
        if (data_url && !authEnabled) {
            $.info(`[BACKEND] downloading data from ${data_url}`);
            download(data_url)
                .then(async (content) => {
                    try {
                        content = JSON.parse(Base64.decode(content));
                        if (!(Object.keys(content.settings).length >= 0)) {
                            throw new Error(
                                '备份文件应该至少包含 settings 字段',
                            );
                        }
                    } catch (err) {
                        try {
                            content = JSON.parse(content);
                            if (!(Object.keys(content.settings).length >= 0)) {
                                throw new Error(
                                    '备份文件应该至少包含 settings 字段',
                                );
                            }
                        } catch (err) {
                            $.error(
                                `Gist 备份文件校验失败, 无法还原\nReason: ${
                                    err.message ?? err
                                }`,
                            );
                            throw new Error('Gist 备份文件校验失败, 无法还原');
                        }
                    }
                    if (data_url_post) {
                        $.info('[BACKEND] executing post-processing script');
                        eval(data_url_post);
                    }

                    $.write(JSON.stringify(content, null, `  `), '#sub-store');

                    $.cache = content;
                    $.persistCache();

                    migrate();
                    $.info(`[BACKEND] restored data from ${data_url}`);
                })
                .catch((e) => {
                    $.error(`[BACKEND] restore data failed`);
                    console.error(e);
                    throw e;
                });
        }
    }
}
