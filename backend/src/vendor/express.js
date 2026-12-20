/* eslint-disable no-undef */
import { ENV } from './open-api';
import {
    describeCorsPolicy,
    getCorsHeaders,
    isOriginAllowed,
    NODE_CORS_ALLOWED_ORIGINS_ENV,
    resolveRuntimeCorsPolicy,
} from '@/utils/cors';
import { getTrustedProxyHops, isAuthEnabled } from '@/utils/auth';

export default function express({ substore: $, port, host }) {
    const { isNode } = ENV();
    const corsPolicy = resolveRuntimeCorsPolicy({ isNode });
    $.info(
        isNode &&
            corsPolicy.source === 'default:node' &&
            !corsPolicy.wildcard &&
            !corsPolicy.allowLocalOrigins
            ? `[CORS] ${NODE_CORS_ALLOWED_ORIGINS_ENV} is not set; using default allowed origins: ${corsPolicy.value}`
            : `[CORS] allowed origins: ${describeCorsPolicy(corsPolicy)}`,
    );

    const authEnabled = isNode && isAuthEnabled();
    const hasExplicitCorsConfig =
        !isNode || corsPolicy.source !== 'default:node';
    const DEFAULT_HEADERS = {
        'Content-Type': 'text/plain;charset=UTF-8',
        'Access-Control-Allow-Methods': 'POST,GET,OPTIONS,PATCH,PUT,DELETE',
        'Access-Control-Allow-Headers': authEnabled
            ? 'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-API-Key, If-Match'
            : 'Origin, X-Requested-With, Content-Type, Accept',
        ...(authEnabled
            ? {
                  'Access-Control-Expose-Headers':
                      'ETag, X-RateLimit-Scope, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After',
              }
            : {}),
        'X-Powered-By': isNode
            ? eval('process.env.SUB_STORE_X_POWERED_BY') || 'Sub-Store'
            : 'Sub-Store',
        ...(authEnabled
            ? {
                  'X-Content-Type-Options': 'nosniff',
                  'X-Frame-Options': 'DENY',
                  'Referrer-Policy': 'no-referrer',
              }
            : {}),
    };

    // node support
    if (isNode) {
        const express_ = eval(`require("express")`);
        const bodyParser = eval(`require("body-parser")`);
        const app = express_();
        const limit = eval('process.env.SUB_STORE_BODY_JSON_LIMIT') || '8mb';
        $.info(`[BACKEND] body JSON limit: ${limit}`);
        app.use((req, res, next) => {
            const originalSetHeader = res.setHeader.bind(res);

            res.setHeader = function (name, value) {
                function normalize(v) {
                    if (typeof v !== 'string') return v;

                    if (['profile-web-page-url'].includes(name.toLowerCase())) {
                        try {
                            const url = new URL(v);

                            return url.href; // 自动 punycode + 标准化
                        } catch {
                            return v;
                        }
                    }

                    return v;
                }

                try {
                    if (Array.isArray(value)) {
                        value = value.map(normalize);
                    } else {
                        value = normalize(value);
                    }

                    return originalSetHeader(name, value);
                } catch (err) {
                    console.log(`Invalid header ignored\n${name}: ${value}`);
                    return this;
                }
            };

            next();
        });
        app.use((req, res, next) => {
            const origin = req.headers?.origin;
            const sameOriginInAuth =
                authEnabled && isSameRequestOrigin(origin, req);
            const result = sameOriginInAuth
                ? {
                      allowed: true,
                      preflight: req.method?.toUpperCase() === 'OPTIONS',
                      headers: {
                          'Access-Control-Allow-Origin': origin,
                          Vary: 'Origin',
                          'Access-Control-Allow-Credentials': 'true',
                      },
                  }
                : authEnabled && origin && !hasExplicitCorsConfig
                  ? {
                        allowed: false,
                        preflight: false,
                        headers: {},
                    }
                  : applyCors(origin, req.method);
            const explicitCorsAllowed =
                authEnabled &&
                !sameOriginInAuth &&
                Boolean(origin) &&
                hasExplicitCorsConfig &&
                result.allowed;
            if (explicitCorsAllowed && !corsPolicy.wildcard) {
                result.headers['Access-Control-Allow-Credentials'] = 'true';
            }
            res.set({
                ...DEFAULT_HEADERS,
                ...result.headers,
            });
            if (!result.allowed) {
                res.status(403).end('CORS origin not allowed');
                return;
            }
            if (result.preflight) {
                res.status(200).end();
                return;
            }
            if (authEnabled) {
                const secFetchSite = String(
                    req.headers?.['sec-fetch-site'] || '',
                )
                    .trim()
                    .toLowerCase();
                const method = String(req.method || 'GET').toUpperCase();
                const reqPath = req.path || '/';
                const isPublicSubscriptionPath =
                    /^\/(s|share)(\/|$)/.test(reqPath) ||
                    /^\/u\/[^/]+\/download(\/|$)/.test(reqPath);
                const isMutatingMethod = !['GET', 'HEAD', 'OPTIONS'].includes(
                    method,
                );
                const isStateChangingGet =
                    method === 'GET' &&
                    /^(\/u\/[^/]+)?\/api\/(utils\/(backup|refresh)|sync(\/|$))/.test(
                        reqPath,
                    );
                if (
                    secFetchSite === 'cross-site' &&
                    !isPublicSubscriptionPath &&
                    (isMutatingMethod || isStateChangingGet) &&
                    !explicitCorsAllowed
                ) {
                    res.status(403).json({
                        status: 'failed',
                        error: {
                            code: 'CSRF_BLOCKED',
                            message: '跨站请求已被安全策略拦截',
                        },
                    });
                    return;
                }
            }
            next();
        });
        app.use(
            bodyParser.json({
                verify: rawBodySaver,
                limit,
            }),
        );
        app.use(
            bodyParser.urlencoded({
                verify: rawBodySaver,
                extended: true,
                limit,
            }),
        );
        app.use(
            bodyParser.raw({ verify: rawBodySaver, type: '*/*', limit }),
        );

        // adapter
        app.start = () => {
            app.get('*', function (req, res) {
                res.status(404).end();
            });
            // eslint-disable-next-line no-unused-vars -- Express detects error middleware by arity.
            app.use((err, req, res, next) => {
                if (
                    err &&
                    (err.type === 'entity.too.large' || err.status === 413)
                ) {
                    res.status(413).json({
                        status: 'failed',
                        error: {
                            code: 'PAYLOAD_TOO_LARGE',
                            message: `请求体超出大小上限（${limit}）`,
                        },
                    });
                    return;
                }
                if (err && err.type === 'entity.parse.failed') {
                    res.status(400).json({
                        status: 'failed',
                        error: {
                            code: 'INVALID_JSON',
                            message: '请求体 JSON 格式无效',
                        },
                    });
                    return;
                }
                next(err);
            });
            const listener = app.listen(port, host, () => {
                const { address, port } = listener.address();
                $.info(`[BACKEND] listening on ${address}:${port}`);
            });
        };
        return app;
    }

    // route handlers
    const handlers = [];

    // http methods
    const METHODS_NAMES = [
        'GET',
        'POST',
        'PUT',
        'DELETE',
        'PATCH',
        'OPTIONS',
        "HEAD'",
        'ALL',
    ];

    // dispatch url to route
    const dispatch = (request, start = 0) => {
        let { method, url, headers, body } = request;
        headers = formatHeaders(headers);
        if (/json/i.test(headers['content-type'])) {
            body = JSON.parse(body);
        }

        method = method.toUpperCase();
        const { path, query } = extractURL(url);
        const cors = applyCors(headers.origin, method);
        if (!cors.allowed) {
            const res = Response();
            res.status(403).send('CORS origin not allowed');
            return;
        }
        if (cors.preflight) {
            const res = Response(cors.headers);
            res.status(200).end();
            return;
        }

        // pattern match
        let handler = null;
        let i;
        let longestMatchedPattern = 0;
        for (i = start; i < handlers.length; i++) {
            if (handlers[i].method === 'ALL' || method === handlers[i].method) {
                const { pattern } = handlers[i];
                if (patternMatched(pattern, path)) {
                    if (pattern.split('/').length > longestMatchedPattern) {
                        handler = handlers[i];
                        longestMatchedPattern = pattern.split('/').length;
                    }
                }
            }
        }
        if (handler) {
            // dispatch to next handler
            const next = () => {
                dispatch(method, url, i);
            };
            const req = {
                method,
                url,
                path,
                query,
                params: extractPathParams(handler.pattern, path),
                headers,
                body,
            };
            const res = Response(cors.headers);
            const cb = handler.callback;

            const errFunc = (err) => {
                res.status(500).json({
                    status: 'failed',
                    message: `Internal Server Error: ${err}`,
                });
            };

            if (cb.constructor.name === 'AsyncFunction') {
                cb(req, res, next).catch(errFunc);
            } else {
                try {
                    cb(req, res, next);
                } catch (err) {
                    errFunc(err);
                }
            }
        } else {
            // no route, return 404
            const res = Response(cors.headers);
            res.status(404).json({
                status: 'failed',
                message: 'ERROR: 404 not found',
            });
        }
    };

    const app = {};

    // attach http methods
    METHODS_NAMES.forEach((method) => {
        app[method.toLowerCase()] = (pattern, callback) => {
            // add handler
            handlers.push({ method, pattern, callback });
        };
    });

    // chainable route
    app.route = (pattern) => {
        const chainApp = {};
        METHODS_NAMES.forEach((method) => {
            chainApp[method.toLowerCase()] = (callback) => {
                // add handler
                handlers.push({ method, pattern, callback });
                return chainApp;
            };
        });
        return chainApp;
    };

    // start service
    app.start = () => {
        dispatch($request);
    };

    return app;

    /************************************************
     Utility Functions
     *************************************************/
    function rawBodySaver(req, res, buf, encoding) {
        if (buf && buf.length) {
            req.rawBody = buf.toString(encoding || 'utf8');
        }
    }

    function Response(corsHeaders = {}) {
        let statusCode = 200;
        const { isQX, isLoon, isSurge, isGUIforCores, isEgern } = ENV();
        const headers = {
            ...DEFAULT_HEADERS,
            ...corsHeaders,
        };
        const STATUS_CODE_MAP = {
            200: 'HTTP/1.1 200 OK',
            201: 'HTTP/1.1 201 Created',
            302: 'HTTP/1.1 302 Found',
            307: 'HTTP/1.1 307 Temporary Redirect',
            308: 'HTTP/1.1 308 Permanent Redirect',
            403: 'HTTP/1.1 403 Forbidden',
            404: 'HTTP/1.1 404 Not Found',
            500: 'HTTP/1.1 500 Internal Server Error',
        };
        return new (class {
            status(code) {
                statusCode = code;
                return this;
            }

            send(body = '') {
                const response = {
                    status: isQX ? STATUS_CODE_MAP[statusCode] : statusCode,
                    body,
                    headers,
                };
                if (isQX || isGUIforCores) {
                    $done(response);
                } else if (isLoon || isSurge || isEgern) {
                    $done({
                        response,
                    });
                }
            }

            end() {
                this.send();
            }

            html(data) {
                this.set('Content-Type', 'text/html;charset=UTF-8');
                this.send(data);
            }

            json(data) {
                this.set('Content-Type', 'application/json;charset=UTF-8');
                this.send(JSON.stringify(data));
            }

            set(key, val) {
                headers[key] = val;
                return this;
            }

            removeHeader(key) {
                delete headers[key];
                return this;
            }
        })();
    }

    function stripWrappingQuotes(value) {
        return `${value ?? ''}`.replace(/^["']|["']$/g, '');
    }

    function isSameRequestOrigin(origin, req) {
        if (!origin) return false;
        try {
            const parsed = new URL(stripWrappingQuotes(origin.trim()));
            const trustedProxy = getTrustedProxyHops() > 0;
            const rawHost =
                (trustedProxy ? req.headers?.['x-forwarded-host'] : '') ||
                req.headers?.host ||
                '';
            const requestHost = `${rawHost}`.split(',')[0].trim().toLowerCase();
            if (!requestHost) return false;
            const xfProto = req.headers?.['x-forwarded-proto'];
            const isHttps =
                Boolean(req.secure) ||
                (typeof xfProto === 'string' &&
                    xfProto
                        .split(',')
                        .some((item) => item.trim().toLowerCase() === 'https'));
            const expectedProtocol = isHttps ? 'https:' : 'http:';
            return (
                parsed.protocol === expectedProtocol &&
                parsed.host.toLowerCase() === requestHost
            );
        } catch {
            return false;
        }
    }

    function applyCors(origin, method) {
        const allowed = isOriginAllowed(corsPolicy, origin);
        return {
            allowed,
            preflight:
                Boolean(origin) &&
                allowed &&
                method?.toUpperCase() === 'OPTIONS',
            headers: allowed ? getCorsHeaders(corsPolicy, origin) : {},
        };
    }
}

function formatHeaders(headers) {
    const result = {};
    for (const k of Object.keys(headers)) {
        result[k.toLowerCase()] = headers[k];
    }
    return result;
}

function patternMatched(pattern, path) {
    if (pattern instanceof RegExp && pattern.test(path)) {
        return true;
    } else {
        // root pattern, match all
        if (pattern === '/') return true;
        // normal string pattern
        if (pattern.indexOf(':') === -1) {
            const spath = path.split('/');
            const spattern = pattern.split('/');
            for (let i = 0; i < spattern.length; i++) {
                if (spath[i] !== spattern[i]) {
                    return false;
                }
            }
            return true;
        } else if (extractPathParams(pattern, path)) {
            // string pattern with path parameters
            return true;
        }
    }
    return false;
}

function extractURL(url) {
    // extract path
    const match = url.match(/https?:\/\/[^/]+(\/[^?]*)/) || [];
    const path = match[1] || '/';

    // extract query string
    const split = url.indexOf('?');
    const query = {};
    if (split !== -1) {
        let hashes = url.slice(url.indexOf('?') + 1).split('&');
        for (let i = 0; i < hashes.length; i++) {
            const hash = hashes[i].split('=');
            query[hash[0]] = decodeURIComponent(hash[1]);
        }
    }
    return {
        path,
        query,
    };
}

function extractPathParams(pattern, path) {
    if (pattern.indexOf(':') === -1) {
        return null;
    } else {
        const params = {};
        for (let i = 0, j = 0; i < pattern.length; i++, j++) {
            if (pattern[i] === ':') {
                let key = [];
                let val = [];
                while (pattern[++i] !== '/' && i < pattern.length) {
                    key.push(pattern[i]);
                }
                while (path[j] !== '/' && j < path.length) {
                    val.push(path[j++]);
                }
                params[key.join('')] = decodeURIComponent(val.join(''));
            } else {
                if (pattern[i] !== path[j]) {
                    return null;
                }
            }
        }
        return params;
    }
}
