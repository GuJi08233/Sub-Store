import getFs from '@/runtime/fs';
import getPath from '@/runtime/path';

const GZIP_SUFFIX = '.gz';
const HASHED_ASSET = /-[0-9a-f]{8}\.[^/\\]+$/i;

export function isHashedFrontendAsset(filePath) {
    return HASHED_ASSET.test(filePath);
}

function readIndexHtml(root, fallbackPath = '/index.html') {
    const fs = getFs();
    const path = getPath();
    if (!fs || !path) return null;

    const cleanRel = String(fallbackPath || '/index.html').replace(/^\/+/, '');
    const htmlPath = path.join(root, cleanRel);
    if (fs.existsSync(htmlPath)) {
        return fs.readFileSync(htmlPath, 'utf-8');
    }

    const gzPath = `${htmlPath}${GZIP_SUFFIX}`;
    if (fs.existsSync(gzPath)) {
        const zlib = eval(`require("zlib")`);
        return zlib.gunzipSync(fs.readFileSync(gzPath)).toString('utf-8');
    }

    return null;
}

export function createFrontendStaticMiddleware(
    root,
    fallbackPath,
    options = {},
) {
    const express = eval(`require("express")`);
    const mime = eval(`require("mime-types")`);
    const { onBeforeIndexFallback, transformIndexHtml } = options;

    const staticFiles = express.static(root, {
        setHeaders(res, filePath) {
            const isGzip = filePath.endsWith(GZIP_SUFFIX);
            const logicalPath = isGzip
                ? filePath.slice(0, -GZIP_SUFFIX.length)
                : filePath;
            const contentType = mime.contentType(mime.lookup(logicalPath));

            if (contentType) res.setHeader('Content-Type', contentType);
            if (isGzip) res.setHeader('Content-Encoding', 'gzip');
            res.vary('Accept-Encoding');
            res.setHeader(
                'Cache-Control',
                isHashedFrontendAsset(logicalPath)
                    ? 'public, max-age=31536000, immutable'
                    : 'public, max-age=0',
            );
        },
    });

    function serveFile(req, res, next) {
        if (
            transformIndexHtml &&
            (req.path === '/' || req.path === '/index.html')
        ) {
            next();
            return;
        }

        if (req.acceptsEncodings(['gzip', 'identity']) !== 'gzip') {
            staticFiles(req, res, next);
            return;
        }

        const originalUrl = req.url;
        req.url = appendGzipSuffix(originalUrl);
        staticFiles(req, res, (error) => {
            req.url = originalUrl;
            if (error) next(error);
            else staticFiles(req, res, next);
        });
        req.url = originalUrl;
    }

    if (!fallbackPath) return serveFile;

    return (req, res, next) => {
        const originalUrl = req.url;
        serveFile(req, res, (error) => {
            if (error) {
                next(error);
                return;
            }

            if (onBeforeIndexFallback && onBeforeIndexFallback(req, res)) {
                return;
            }

            if (transformIndexHtml) {
                if (req.method !== 'GET' && req.method !== 'HEAD') {
                    res.status(404).end();
                    return;
                }
                const html = readIndexHtml(root, fallbackPath);
                if (html == null) {
                    res.status(404).end();
                    return;
                }
                const transformed = transformIndexHtml(html, req);
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                res.setHeader(
                    'Cache-Control',
                    'no-store, no-cache, must-revalidate',
                );
                res.status(200).send(req.method === 'HEAD' ? '' : transformed);
                return;
            }

            req.url = fallbackPath;
            serveFile(req, res, (fallbackError) => {
                req.url = originalUrl;
                next(fallbackError);
            });
            req.url = originalUrl;
        });
    };
}

function appendGzipSuffix(url) {
    const queryStart = url.indexOf('?');
    if (queryStart === -1) return `${url}${GZIP_SUFFIX}`;
    return `${url.slice(0, queryStart)}${GZIP_SUFFIX}${url.slice(queryStart)}`;
}
