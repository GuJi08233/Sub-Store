import {
    NetworkError,
    InternalServerError,
    ResourceNotFoundError,
    RequestInvalidError,
} from './errors';
import {
    deleteByName,
    findByName,
    insertByPosition,
    updateByName,
} from '@/utils/database';
import { getCreateItemPosition } from '@/utils/create-item-position';
import {
    SUBS_KEY,
    COLLECTIONS_KEY,
    ARTIFACTS_KEY,
    FILES_KEY,
} from '@/constants';
import {
    getFlowHeaders,
    parseFlowHeaders,
    getRmainingDays,
} from '@/utils/flow';
import { archiveSubscription } from '@/utils/archive';
import { success, failed } from './response';
import $ from '@/core/app';
import { formatDateTime } from '@/utils';
import { maskAgeSecretInUrl, normalizeAgePublicKeyConfig } from '@/utils/age';
import { normalizeEditorLanguageConfig } from '@/utils/editor-language';
import { getCurrentUserContext } from '@/utils/user-store';
import {
    filterSubsForApiKey,
    isAuthEnabled,
    removeSubFromApiKeys,
    renameSubInApiKeys,
    renameSubInCustomLinks,
} from '@/utils/auth';
import { validateSafeRegexPattern } from '@/utils/safe-regex';
import {
    applyIncrementalNodeDelete,
    applyIncrementalNodeUpsert,
    buildApiKeySubSummary,
    computeContentHash,
    computeContentLength,
    computeSubStateHash,
    countSubscriptionNodes,
    deleteSubSnapshots,
    extractRemoteUrlMeta,
    formatEtag,
    matchesIfMatchHeader,
    parseIncrementalNodesBatch,
    renameSubSnapshots,
    saveSubSnapshot,
    validateClashYamlContent,
    validateRemoteSubUrl,
} from '@/utils/sub-content';

if (!$.read(SUBS_KEY)) $.write({}, SUBS_KEY);

export default function register($app) {
    $app.get('/api/sub/flow/:name', getFlowInfo);

    $app.route('/api/sub/:name/nodes/delete').post(deleteSubscriptionNodes);
    $app.route('/api/sub/:name/nodes')
        .post(upsertSubscriptionNodes)
        .delete(deleteSubscriptionNodes);

    $app.route('/api/sub/:name')
        .get(getSubscription)
        .patch(updateSubscription)
        .delete(deleteSubscription);

    $app.route('/api/subs')
        .get(getAllSubscriptions)
        .post(createSubscription)
        .put(replaceSubscriptions);
}

// subscriptions API
async function getFlowInfo(req, res) {
    let { name } = req.params;
    let { url } = req.query;
    if (url) {
        $.info(`指定远程订阅 URL: ${maskAgeSecretInUrl(url)}`);
    }
    const allSubs = $.read(SUBS_KEY);
    const sub = findByName(allSubs, name);
    if (!sub) {
        failed(
            res,
            new ResourceNotFoundError(
                'RESOURCE_NOT_FOUND',
                `Subscription ${name} does not exist!`,
            ),
            404,
        );
        return;
    }
    if (req.query.noFlow || sub.noFlow) {
        failed(
            res,
            new RequestInvalidError(
                'NO_FLOW_INFO',
                'N/A',
                `Subscription ${name}: noFlow`,
            ),
            400,
        );
        return;
    }
    if (
        sub.source === 'local' &&
        !['localFirst', 'remoteFirst'].includes(sub.mergeSources)
    ) {
        if (sub.subUserinfo) {
            let subUserInfo;
            if (/^https?:\/\//.test(sub.subUserinfo)) {
                try {
                    subUserInfo = await getFlowHeaders(
                        undefined,
                        undefined,
                        undefined,
                        sub.proxy,
                        sub.subUserinfo,
                    );
                } catch (e) {
                    $.error(
                        `订阅 ${name} 使用自定义流量链接 ${
                            sub.subUserinfo
                        } 获取流量信息时发生错误: ${JSON.stringify(e)}`,
                    );
                }
            } else {
                subUserInfo = sub.subUserinfo;
            }
            try {
                success(res, {
                    ...parseFlowHeaders(subUserInfo),
                });
            } catch (e) {
                $.error(
                    `Failed to parse flow info for local subscription ${name}: ${
                        e.message ?? e
                    }`,
                );
                failed(
                    res,
                    new RequestInvalidError(
                        'NO_FLOW_INFO',
                        'N/A',
                        `Failed to parse flow info`,
                    ),
                );
            }
        } else {
            failed(
                res,
                new RequestInvalidError(
                    'NO_FLOW_INFO',
                    'N/A',
                    `Local subscription ${name} has no flow information!`,
                ),
            );
        }
        return;
    }
    try {
        url =
            `${url || sub.url}`
                .split(/[\r\n]+/)
                .map((i) => i.trim())
                .filter((i) => i.length)?.[0] || '';

        let $arguments = {};
        const rawArgs = url.split('#');
        url = url.split('#')[0];
        if (rawArgs.length > 1) {
            try {
                // 支持 `#${encodeURIComponent(JSON.stringify({arg1: "1"}))}`
                $arguments = JSON.parse(decodeURIComponent(rawArgs[1]));
            } catch (e) {
                for (const pair of rawArgs[1].split('&')) {
                    const key = pair.split('=')[0];
                    const value = pair.split('=')[1];
                    // 部分兼容之前的逻辑 const value = pair.split('=')[1] || true;
                    $arguments[key] =
                        value == null || value === ''
                            ? true
                            : decodeURIComponent(value);
                }
            }
        }
        if ($arguments.noFlow || !/^https?/.test(url)) {
            failed(
                res,
                new RequestInvalidError(
                    'NO_FLOW_INFO',
                    'N/A',
                    `Subscription ${name}: noFlow`,
                ),
            );
            return;
        }
        const flowHeaders = await getFlowHeaders(
            $arguments?.insecure ? `${url}#insecure` : url,
            $arguments.flowUserAgent,
            undefined,
            sub.proxy,
            $arguments.flowUrl,
            $arguments.flowHeaders,
        );
        if (!flowHeaders && !sub.subUserinfo) {
            failed(
                res,
                new InternalServerError(
                    'NO_FLOW_INFO',
                    'No flow info',
                    `Failed to fetch flow headers`,
                ),
            );
            return;
        }
        try {
            const remainingDays = getRmainingDays({
                resetDay: $arguments.resetDay,
                startDate: $arguments.startDate,
                cycleDays: $arguments.cycleDays,
            });
            let subUserInfo;
            if (/^https?:\/\//.test(sub.subUserinfo)) {
                try {
                    subUserInfo = await getFlowHeaders(
                        undefined,
                        undefined,
                        undefined,
                        sub.proxy,
                        sub.subUserinfo,
                    );
                } catch (e) {
                    $.error(
                        `订阅 ${name} 使用自定义流量链接 ${
                            sub.subUserinfo
                        } 获取流量信息时发生错误: ${JSON.stringify(e)}`,
                    );
                }
            } else {
                subUserInfo = sub.subUserinfo;
            }
            const result = {
                ...parseFlowHeaders(
                    [subUserInfo, flowHeaders].filter((i) => i).join('; '),
                ),
            };
            if (remainingDays != null) {
                result.remainingDays = remainingDays;
            }
            success(res, result);
        } catch (e) {
            $.error(
                `Failed to parse flow info for local subscription ${name}: ${
                    e.message ?? e
                }`,
            );
            failed(
                res,
                new RequestInvalidError(
                    'NO_FLOW_INFO',
                    'N/A',
                    `Failed to parse flow info`,
                ),
            );
        }
    } catch (err) {
        failed(
            res,
            new NetworkError(
                `URL_NOT_ACCESSIBLE`,
                `The URL for subscription ${name} is inaccessible.`,
            ),
        );
    }
}

function createSubscription(req, res) {
    try {
        const sub = createSubscriptionItem(req.body);
        success(res, sub, 201);
    } catch (error) {
        failed(
            res,
            error,
            error?.code === 'INVALID_EXCLUDE_FILTER' ? 400 : undefined,
        );
    }
}

function getSubscription(req, res) {
    let { name } = req.params;
    let { raw } = req.query;
    const allSubs = $.read(SUBS_KEY);
    const sub = findByName(allSubs, name);
    if (sub) {
        delete sub.subscriptions;
        const stateHash = computeSubStateHash(sub);
        res.set('ETag', formatEtag(stateHash));
        if (req._subStoreApiKey) {
            const summary = buildApiKeySubSummary(sub);
            if (req._subStoreApiAudit) {
                req._subStoreApiAudit.contentBeforeHash = stateHash;
                if (typeof summary.nodeCount === 'number') {
                    req._subStoreApiAudit.nodeCountBefore = summary.nodeCount;
                }
            }
            success(res, summary);
            return;
        }
        if (raw) {
            res.set('content-type', 'application/json')
                .set('access-control-expose-headers', 'content-disposition')
                .set(
                    'content-disposition',
                    `attachment; filename="${encodeURIComponent(
                        `sub-store_subscription_${name}_${formatDateTime(
                            new Date(),
                        )}.json`,
                    )}"`,
                )
                .send(JSON.stringify(sub));
        } else {
            success(res, sub);
        }
    } else {
        if (req._subStoreApiAudit) {
            req._subStoreApiAudit.errorCode = 'SUBSCRIPTION_NOT_FOUND';
        }
        failed(
            res,
            new ResourceNotFoundError(
                `SUBSCRIPTION_NOT_FOUND`,
                `Subscription ${name} does not exist`,
            ),
            404,
        );
    }
}

function normalizeSubExcludeFilter(sub) {
    if (!sub || typeof sub !== 'object' || sub.excludeFilter === undefined) {
        return;
    }
    const check = validateSafeRegexPattern(sub.excludeFilter);
    if (!check.valid) {
        throw new RequestInvalidError('INVALID_EXCLUDE_FILTER', check.reason);
    }
    sub.excludeFilter = check.pattern;
}

function sendContentError(req, res, err) {
    const status = err?.statusCode || 400;
    const code = err?.code || 'INVALID_CONTENT';
    const message = err?.message || '操作失败';
    const details = Array.isArray(err?.duplicates)
        ? { duplicates: err.duplicates }
        : undefined;
    if (req && req._subStoreApiAudit) {
        req._subStoreApiAudit.errorCode = code;
    }
    if (status === 404) {
        failed(res, new ResourceNotFoundError(code, message, details), 404);
        return;
    }
    failed(res, new RequestInvalidError(code, message, details), status);
}

function updateSubscription(req, res) {
    let { name } = req.params;
    let sub = req.body;
    const apiKey = req._subStoreApiKey || null;

    const allSubs = $.read(SUBS_KEY);
    const oldSub = findByName(allSubs, name);
    if (!oldSub) {
        if (req._subStoreApiAudit) {
            req._subStoreApiAudit.errorCode = 'RESOURCE_NOT_FOUND';
        }
        failed(
            res,
            new ResourceNotFoundError(
                'RESOURCE_NOT_FOUND',
                `Subscription ${name} does not exist!`,
            ),
            404,
        );
        return;
    }

    const isOldLocal = oldSub.source === 'local';
    if (apiKey && apiKey.permissions?.subs?.mode === 'selected') {
        const isPlainBody =
            sub !== null && typeof sub === 'object' && !Array.isArray(sub);
        const keys = isPlainBody ? Object.keys(sub) : [];
        const primaryField = isOldLocal ? 'content' : 'url';
        const extraFields = Array.isArray(
            apiKey.permissions?.subs?.allowedFields,
        )
            ? apiKey.permissions.subs.allowedFields
            : [];
        const allowedFieldSet = new Set([primaryField, ...extraFields]);
        const invalidKeys = keys.filter((k) => !allowedFieldSet.has(k));
        if (!isPlainBody || keys.length === 0 || invalidKeys.length > 0) {
            if (req._subStoreApiAudit) {
                req._subStoreApiAudit.errorCode = 'INVALID_SCOPED_PATCH_FIELDS';
            }
            const allowedText = [...allowedFieldSet].join(', ');
            failed(
                res,
                new RequestInvalidError(
                    'INVALID_SCOPED_PATCH_FIELDS',
                    invalidKeys.length > 0
                        ? `指定范围 API 密钥无权修改字段: ${invalidKeys.join(', ')}（当前${isOldLocal ? '本地' : '远程'}订阅仅允许: ${allowedText}）`
                        : `请至少传入一个允许修改的字段（当前${isOldLocal ? '本地' : '远程'}订阅仅允许: ${allowedText}）`,
                ),
                400,
            );
            return;
        }
    }

    if (sub && typeof sub === 'object') {
        delete sub.subscriptions;
    }

    const previousContent =
        typeof oldSub.content === 'string' ? oldSub.content : '';
    const previousStateHash = computeSubStateHash(oldSub);
    const previousNodeCount = isOldLocal
        ? countSubscriptionNodes(previousContent)
        : null;

    if (req._subStoreApiAudit) {
        req._subStoreApiAudit.contentBeforeHash = previousStateHash;
        if (isOldLocal) {
            req._subStoreApiAudit.nodeCountBefore = previousNodeCount;
        }
    }

    if (!matchesIfMatchHeader(req.headers?.['if-match'], previousStateHash)) {
        res.set('ETag', formatEtag(previousStateHash));
        if (req._subStoreApiAudit) {
            req._subStoreApiAudit.errorCode = 'CONFLICT';
        }
        failed(
            res,
            new RequestInvalidError(
                'CONFLICT',
                '订阅内容已被其他请求修改（If-Match 与当前 ETag 不一致），请重新拉取后再提交',
            ),
            409,
        );
        return;
    }

    let validatedContentInfo = null;
    if (apiKey && sub.content !== undefined) {
        try {
            validatedContentInfo = validateClashYamlContent(sub.content);
        } catch (err) {
            sendContentError(req, res, err);
            return;
        }
    }

    if (apiKey && sub.url !== undefined) {
        try {
            validateRemoteSubUrl(sub.url);
        } catch (err) {
            sendContentError(req, res, err);
            return;
        }
    }

    if (!sub.name) sub.name = oldSub.name;
    const newSub = {
        ...oldSub,
        ...sub,
    };
    try {
        normalizeAgePublicKeyConfig(newSub);
        normalizeEditorLanguageConfig(newSub);
        normalizeSubExcludeFilter(newSub);
    } catch (err) {
        if (req._subStoreApiAudit) {
            req._subStoreApiAudit.errorCode = err?.code || 'INVALID_PAYLOAD';
        }
        failed(
            res,
            err,
            err?.code === 'INVALID_EXCLUDE_FILTER' ? 400 : undefined,
        );
        return;
    }

    // Check duplicate rename before mutating any state or snapshots
    if (name !== sub.name && findByName(allSubs, sub.name)) {
        if (req._subStoreApiAudit) {
            req._subStoreApiAudit.errorCode = 'DUPLICATE_KEY';
        }
        failed(
            res,
            new RequestInvalidError(
                'DUPLICATE_KEY',
                `Subscription ${sub.name} already exists.`,
            ),
            400,
        );
        return;
    }

    const isNewLocal = newSub.source === 'local';
    const nextContent =
        typeof newSub.content === 'string' ? newSub.content : '';
    const previousContentHash = computeContentHash(previousContent);
    const nextContentHash = validatedContentInfo
        ? validatedContentInfo.contentHash
        : computeContentHash(nextContent);
    const nextContentLength = validatedContentInfo
        ? validatedContentInfo.contentLength
        : computeContentLength(nextContent);
    const nextNodeCount = isNewLocal
        ? validatedContentInfo
            ? validatedContentInfo.nodeCount
            : countSubscriptionNodes(nextContent)
        : null;
    const contentChanged = previousContentHash !== nextContentHash;
    const nextStateHash = computeSubStateHash(newSub);
    const stateChanged = previousStateHash !== nextStateHash;
    const now = Date.now();
    newSub.updatedAt = now;

    const ctx = isAuthEnabled() ? getCurrentUserContext() : null;
    if (isOldLocal && contentChanged && ctx?.userId) {
        saveSubSnapshot(ctx.userId, name, previousContent, {
            source: apiKey ? 'api_key' : 'session',
            actor: apiKey
                ? apiKey.name || apiKey.id
                : req._subStoreUser?.username || '',
        });
    }

    $.info(`正在更新订阅： ${name}`);
    // allow users to update the subscription name
    if (name !== sub.name) {
        // update all collections refer to this name
        const allCols = $.read(COLLECTIONS_KEY) || [];
        for (const collection of allCols) {
            const idx = collection.subscriptions.indexOf(name);
            if (idx !== -1) {
                collection.subscriptions[idx] = sub.name;
            }
        }

        // update all artifacts referring this subscription
        const allArtifacts = $.read(ARTIFACTS_KEY) || [];
        for (const artifact of allArtifacts) {
            if (artifact.type === 'subscription' && artifact.source == name) {
                artifact.source = sub.name;
            }
        }
        // update all files referring this subscription
        const allFiles = $.read(FILES_KEY) || [];
        for (const file of allFiles) {
            if (file.sourceType === 'subscription' && file.sourceName == name) {
                file.sourceName = sub.name;
            }
        }

        $.write(allCols, COLLECTIONS_KEY);
        $.write(allArtifacts, ARTIFACTS_KEY);
        $.write(allFiles, FILES_KEY);
        if (ctx?.userId) {
            renameSubInCustomLinks(ctx.userId, name, sub.name);
            renameSubInApiKeys(ctx.userId, name, sub.name);
            renameSubSnapshots(ctx.userId, name, sub.name);
        }
    }
    updateByName(allSubs, name, newSub);
    $.write(allSubs, SUBS_KEY);

    if (req._subStoreApiAudit) {
        req._subStoreApiAudit.contentAfterHash = nextStateHash;
        if (isNewLocal) {
            req._subStoreApiAudit.nodeCountAfter = nextNodeCount;
        }
    }
    res.set('ETag', formatEtag(nextStateHash));

    if (apiKey) {
        if (isNewLocal) {
            success(res, {
                name: newSub.name,
                displayName: newSub.displayName || '',
                source: 'local',
                process: Array.isArray(newSub.process) ? newSub.process : [],
                updatedAt: now,
                nodeCount: nextNodeCount,
                previousNodeCount: previousNodeCount ?? 0,
                deltaNodeCount: nextNodeCount - (previousNodeCount ?? 0),
                contentHash: nextContentHash,
                previousContentHash,
                contentLength: nextContentLength,
                changed: contentChanged,
            });
            return;
        }
        const remoteMeta = extractRemoteUrlMeta(newSub.url ?? '');
        success(res, {
            name: newSub.name,
            displayName: newSub.displayName || '',
            source: newSub.source || 'remote',
            process: Array.isArray(newSub.process) ? newSub.process : [],
            updatedAt: now,
            host: remoteMeta.host,
            urlHash: remoteMeta.urlHash,
            previousUrlHash: previousStateHash,
            changed: stateChanged,
        });
        return;
    }
    success(res, newSub);
}

function upsertSubscriptionNodes(req, res) {
    const { name } = req.params;
    const allSubs = $.read(SUBS_KEY);
    const oldSub = findByName(allSubs, name);
    if (!oldSub) {
        if (req._subStoreApiAudit) {
            req._subStoreApiAudit.errorCode = 'RESOURCE_NOT_FOUND';
        }
        failed(
            res,
            new ResourceNotFoundError(
                'RESOURCE_NOT_FOUND',
                `Subscription ${name} does not exist!`,
            ),
            404,
        );
        return;
    }
    if (oldSub.source !== 'local') {
        if (req._subStoreApiAudit) {
            req._subStoreApiAudit.errorCode = 'REMOTE_SUB_NOT_SUPPORTED';
        }
        failed(
            res,
            new RequestInvalidError(
                'REMOTE_SUB_NOT_SUPPORTED',
                '增量节点增删接口仅适用于本地订阅 (source: local)，远程订阅请通过 PATCH /api/sub/:name 更新 url',
            ),
            409,
        );
        return;
    }

    const previousContent =
        typeof oldSub.content === 'string' ? oldSub.content : '';
    const previousContentHash = computeContentHash(previousContent);
    const previousNodeCount = countSubscriptionNodes(previousContent);
    if (req._subStoreApiAudit) {
        req._subStoreApiAudit.contentBeforeHash = previousContentHash;
        req._subStoreApiAudit.nodeCountBefore = previousNodeCount;
    }

    if (!matchesIfMatchHeader(req.headers?.['if-match'], previousContentHash)) {
        res.set('ETag', formatEtag(previousContentHash));
        if (req._subStoreApiAudit) {
            req._subStoreApiAudit.errorCode = 'CONFLICT';
        }
        failed(
            res,
            new RequestInvalidError(
                'CONFLICT',
                '订阅内容已被其他请求修改（If-Match 与当前 ETag 不一致），请重新拉取后再提交',
            ),
            409,
        );
        return;
    }

    let result;
    try {
        const mode = req.body?.mode ?? 'upsert';
        const parsedEntries = parseIncrementalNodesBatch(req.body?.nodes);
        result = applyIncrementalNodeUpsert(
            previousContent,
            parsedEntries,
            mode,
        );
    } catch (err) {
        sendContentError(req, res, err);
        return;
    }

    const now = Date.now();
    const changed = result.contentHash !== previousContentHash;
    if (changed) {
        const ctx = isAuthEnabled() ? getCurrentUserContext() : null;
        if (ctx?.userId) {
            saveSubSnapshot(ctx.userId, name, previousContent, {
                source: req._subStoreApiKey ? 'api_key' : 'session',
                actor: req._subStoreApiKey
                    ? req._subStoreApiKey.name || req._subStoreApiKey.id
                    : req._subStoreUser?.username || '',
            });
        }
        oldSub.content = result.content;
        oldSub.updatedAt = now;
        $.write(allSubs, SUBS_KEY);
    }

    if (req._subStoreApiAudit) {
        req._subStoreApiAudit.contentAfterHash = result.contentHash;
        req._subStoreApiAudit.nodeCountAfter = result.nodeCount;
    }
    res.set('ETag', formatEtag(result.contentHash));

    success(res, {
        updatedAt: changed ? now : (oldSub.updatedAt ?? null),
        added: result.added,
        updated: result.updated,
        removed: result.removed,
        skipped: result.skipped,
        notFound: result.notFound,
        nodeCount: result.nodeCount,
        previousNodeCount: result.previousNodeCount,
        contentHash: result.contentHash,
        previousContentHash: result.previousContentHash,
        contentLength: result.contentLength,
    });
}

function deleteSubscriptionNodes(req, res) {
    const { name } = req.params;
    const allSubs = $.read(SUBS_KEY);
    const oldSub = findByName(allSubs, name);
    if (!oldSub) {
        if (req._subStoreApiAudit) {
            req._subStoreApiAudit.errorCode = 'RESOURCE_NOT_FOUND';
        }
        failed(
            res,
            new ResourceNotFoundError(
                'RESOURCE_NOT_FOUND',
                `Subscription ${name} does not exist!`,
            ),
            404,
        );
        return;
    }
    if (oldSub.source !== 'local') {
        if (req._subStoreApiAudit) {
            req._subStoreApiAudit.errorCode = 'REMOTE_SUB_NOT_SUPPORTED';
        }
        failed(
            res,
            new RequestInvalidError(
                'REMOTE_SUB_NOT_SUPPORTED',
                '增量节点增删接口仅适用于本地订阅 (source: local)，远程订阅请通过 PATCH /api/sub/:name 更新 url',
            ),
            409,
        );
        return;
    }

    const previousContent =
        typeof oldSub.content === 'string' ? oldSub.content : '';
    const previousContentHash = computeContentHash(previousContent);
    const previousNodeCount = countSubscriptionNodes(previousContent);
    if (req._subStoreApiAudit) {
        req._subStoreApiAudit.contentBeforeHash = previousContentHash;
        req._subStoreApiAudit.nodeCountBefore = previousNodeCount;
    }

    if (!matchesIfMatchHeader(req.headers?.['if-match'], previousContentHash)) {
        res.set('ETag', formatEtag(previousContentHash));
        if (req._subStoreApiAudit) {
            req._subStoreApiAudit.errorCode = 'CONFLICT';
        }
        failed(
            res,
            new RequestInvalidError(
                'CONFLICT',
                '订阅内容已被其他请求修改（If-Match 与当前 ETag 不一致），请重新拉取后再提交',
            ),
            409,
        );
        return;
    }

    let result;
    try {
        result = applyIncrementalNodeDelete(previousContent, req.body?.names);
    } catch (err) {
        sendContentError(req, res, err);
        return;
    }

    const now = Date.now();
    const changed = result.contentHash !== previousContentHash;
    if (changed) {
        const ctx = isAuthEnabled() ? getCurrentUserContext() : null;
        if (ctx?.userId) {
            saveSubSnapshot(ctx.userId, name, previousContent, {
                source: req._subStoreApiKey ? 'api_key' : 'session',
                actor: req._subStoreApiKey
                    ? req._subStoreApiKey.name || req._subStoreApiKey.id
                    : req._subStoreUser?.username || '',
            });
        }
        oldSub.content = result.content;
        oldSub.updatedAt = now;
        $.write(allSubs, SUBS_KEY);
    }

    if (req._subStoreApiAudit) {
        req._subStoreApiAudit.contentAfterHash = result.contentHash;
        req._subStoreApiAudit.nodeCountAfter = result.nodeCount;
    }
    res.set('ETag', formatEtag(result.contentHash));

    success(res, {
        updatedAt: changed ? now : (oldSub.updatedAt ?? null),
        added: result.added,
        updated: result.updated,
        removed: result.removed,
        skipped: result.skipped,
        notFound: result.notFound,
        nodeCount: result.nodeCount,
        previousNodeCount: result.previousNodeCount,
        contentHash: result.contentHash,
        previousContentHash: result.previousContentHash,
        contentLength: result.contentLength,
    });
}

function deleteSubscription(req, res) {
    try {
        const { name } = req.params;
        $.info(`删除订阅：${name}...`);
        if (shouldArchiveDeletion(req.query.mode)) {
            archiveSubscription(name);
        }
        deleteSubscriptionItem(name);
        success(res);
    } catch (error) {
        failed(res, error);
    }
}

function getAllSubscriptions(req, res) {
    const allSubs = $.read(SUBS_KEY);
    if (req._subStoreApiKey) {
        const filtered = filterSubsForApiKey(
            req._subStoreApiKey,
            allSubs || [],
        );
        success(
            res,
            filtered.map((sub) => buildApiKeySubSummary(sub)),
        );
        return;
    }
    success(res, allSubs);
}

function replaceSubscriptions(req, res) {
    try {
        const allSubs = req.body;
        allSubs.forEach((sub) => {
            normalizeAgePublicKeyConfig(sub);
            normalizeEditorLanguageConfig(sub);
            normalizeSubExcludeFilter(sub);
        });
        $.write(allSubs, SUBS_KEY);
        success(res);
    } catch (error) {
        failed(
            res,
            error,
            error?.code === 'INVALID_EXCLUDE_FILTER' ? 400 : undefined,
        );
    }
}

function createSubscriptionItem(rawSub) {
    const sub = {
        ...rawSub,
    };
    normalizeAgePublicKeyConfig(sub);
    normalizeEditorLanguageConfig(sub);
    normalizeSubExcludeFilter(sub);
    delete sub.subscriptions;
    $.info(`正在创建订阅： ${sub.name}`);
    if (/\//.test(sub.name)) {
        throw new RequestInvalidError(
            'INVALID_NAME',
            `Subscription ${sub.name} is invalid`,
        );
    }
    const allSubs = $.read(SUBS_KEY);
    if (findByName(allSubs, sub.name)) {
        throw new RequestInvalidError(
            'DUPLICATE_KEY',
            `Subscription ${sub.name} already exists.`,
        );
    }
    insertByPosition(allSubs, sub, getCreateItemPosition());
    $.write(allSubs, SUBS_KEY);
    return sub;
}

function deleteSubscriptionItem(name) {
    const allSubs = $.read(SUBS_KEY);
    const sub = findByName(allSubs, name);
    if (!sub) {
        throw new ResourceNotFoundError(
            'RESOURCE_NOT_FOUND',
            `Subscription ${name} does not exist!`,
        );
    }
    deleteByName(allSubs, name);
    $.write(allSubs, SUBS_KEY);

    const allCols = $.read(COLLECTIONS_KEY) || [];
    for (const collection of allCols) {
        collection.subscriptions = collection.subscriptions.filter(
            (subscriptionName) => subscriptionName !== name,
        );
    }
    $.write(allCols, COLLECTIONS_KEY);
    if (isAuthEnabled()) {
        const ctx = getCurrentUserContext();
        if (ctx?.userId) {
            removeSubFromApiKeys(ctx.userId, name);
            deleteSubSnapshots(ctx.userId, name);
        }
    }
    return sub;
}

function shouldArchiveDeletion(mode) {
    if (mode == null || mode === '' || mode === 'permanent') {
        return false;
    }
    if (mode === 'archive') {
        return true;
    }
    throw new RequestInvalidError(
        'INVALID_DELETE_MODE',
        `Unsupported delete mode: ${mode}`,
    );
}

export { createSubscriptionItem, deleteSubscriptionItem };
