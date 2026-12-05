import { expect } from 'chai';
import { after, before, describe, it } from 'mocha';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import zlib from 'zlib';

const backendPath = path.resolve(__dirname, '../../..');
const bundlePath = path.join(backendPath, 'dist/sub-store.bundle.js');

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = http.createServer();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

function extractCookieValue(res) {
    const setCookie = res.headers.get('set-cookie');
    if (!setCookie) return '';
    return setCookie.split(';')[0];
}

async function httpRequest(baseUrl, pathname, options = {}) {
    const { method = 'GET', headers = {}, body, cookie } = options;
    const reqHeaders = { ...headers };
    if (cookie) {
        reqHeaders.Cookie = cookie;
    }
    if (body !== undefined && !reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
    }
    const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: reqHeaders,
        body:
            body === undefined
                ? undefined
                : typeof body === 'string'
                  ? body
                  : JSON.stringify(body),
        redirect: 'manual',
    });
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        // non-JSON response
    }
    return {
        status: res.status,
        headers: res.headers,
        text,
        json,
        cookie: extractCookieValue(res),
    };
}

describe('multi-user auth, isolation, unified links & merged frontend e2e', function () {
    this.timeout(30000);

    let tempRoot;
    let dataDir;
    let frontendDir;
    let baseUrl;
    let port;
    let child;

    let adminUser;
    let adminCookie;
    let aliceUser;
    let aliceCookie;
    let unifiedAllToken;
    let unifiedAllLinkId;
    let unifiedSubToken;
    let aliceShareToken;

    before(async function () {
        if (!fs.existsSync(bundlePath)) {
            const build = spawnSync(process.execPath, ['bundle-esbuild.js'], {
                cwd: backendPath,
                encoding: 'utf8',
            });
            expect(build.status, build.stderr).to.equal(0);
        }

        tempRoot = fs.mkdtempSync(
            path.join(os.tmpdir(), 'sub-store-auth-e2e-'),
        );
        dataDir = path.join(tempRoot, 'data');
        frontendDir = path.join(tempRoot, 'frontend');
        fs.mkdirSync(dataDir, { recursive: true });
        fs.mkdirSync(path.join(frontendDir, 'assets'), { recursive: true });

        const htmlContent =
            '<!DOCTYPE html><html><head><title>Sub-Store</title></head><body><div id="app"></div></body></html>';
        fs.writeFileSync(path.join(frontendDir, 'index.html'), htmlContent);
        fs.writeFileSync(
            path.join(frontendDir, 'index.html.gz'),
            zlib.gzipSync(Buffer.from(htmlContent)),
        );
        fs.writeFileSync(
            path.join(frontendDir, 'assets/app.js'),
            'console.log("sub-store-frontend");',
        );

        port = await getFreePort();
        baseUrl = `http://127.0.0.1:${port}`;

        child = spawn(process.execPath, [bundlePath], {
            cwd: backendPath,
            env: {
                ...process.env,
                SUB_STORE_AUTH_ENABLED: 'true',
                SUB_STORE_BACKEND_MERGE: 'true',
                SUB_STORE_FRONTEND_BACKEND_PATH: '/',
                SUB_STORE_BACKEND_API_HOST: '127.0.0.1',
                SUB_STORE_BACKEND_API_PORT: `${port}`,
                SUB_STORE_DATA_BASE_PATH: dataDir,
                SUB_STORE_FRONTEND_PATH: frontendDir,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const deadline = Date.now() + 15000;
        let ready = false;
        while (Date.now() < deadline && !ready) {
            try {
                const statusRes = await httpRequest(baseUrl, '/auth/api/status');
                if (statusRes.status === 200) {
                    ready = true;
                    break;
                }
            } catch {
                // wait for server startup
            }
            await new Promise((r) => setTimeout(r, 150));
        }
        expect(ready, 'server failed to start in time').to.equal(true);
    });

    after(async function () {
        if (child && child.exitCode === null) {
            child.kill();
            await new Promise((resolve) => child.once('exit', resolve));
        }
        if (tempRoot && fs.existsSync(tempRoot)) {
            fs.rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('1. redirects uninitialized root to /auth/setup and blocks /api/subs', async function () {
        const statusRes = await httpRequest(baseUrl, '/auth/api/status');
        expect(statusRes.status).to.equal(200);
        expect(statusRes.json.data.initialized).to.equal(false);
        expect(statusRes.json.data.authenticated).to.equal(false);

        const rootRes = await httpRequest(baseUrl, '/');
        expect(rootRes.status).to.equal(302);
        expect(rootRes.headers.get('location')).to.equal('/auth/setup');

        const apiRes = await httpRequest(baseUrl, '/api/subs');
        expect(apiRes.status).to.equal(401);
    });

    it('2. creates the sole admin via /auth/api/setup and rejects a second setup', async function () {
        const setupRes = await httpRequest(baseUrl, '/auth/api/setup', {
            method: 'POST',
            body: {
                username: 'admin',
                displayName: '超级管理员',
                password: 'AdminPassword123',
            },
        });
        expect(setupRes.status).to.equal(201);
        expect(setupRes.json.status).to.equal('success');
        expect(setupRes.json.data.user.role).to.equal('admin');
        expect(setupRes.json.data.user.subKey).to.be.a('string').with.length.greaterThan(10);
        expect(setupRes.headers.get('set-cookie')).to.include('HttpOnly');
        adminUser = setupRes.json.data.user;
        adminCookie = setupRes.cookie;

        const secondSetup = await httpRequest(baseUrl, '/auth/api/setup', {
            method: 'POST',
            body: {
                username: 'admin2',
                password: 'AnotherPassword123',
            },
        });
        expect(secondSetup.status).to.equal(409);
    });

    it('3. allows admin to create standard users and denies non-admin access to admin APIs', async function () {
        const createRes = await httpRequest(baseUrl, '/auth/api/admin/users', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                username: 'alice',
                displayName: 'Alice',
                password: 'AlicePassword123',
            },
        });
        expect(createRes.status).to.equal(201);
        expect(createRes.json.data.role).to.equal('user');
        aliceUser = createRes.json.data;

        const loginRes = await httpRequest(baseUrl, '/auth/api/login', {
            method: 'POST',
            body: {
                username: 'alice',
                password: 'AlicePassword123',
            },
        });
        expect(loginRes.status).to.equal(200);
        aliceCookie = loginRes.cookie;
        expect(aliceCookie).to.include('sub_store_session=');

        const forbiddenRes = await httpRequest(baseUrl, '/auth/api/admin/users', {
            cookie: aliceCookie,
        });
        expect(forbiddenRes.status).to.equal(403);
    });

    it('4. isolates subscriptions and storage files per user', async function () {
        const adminCreateSub = await httpRequest(
            baseUrl,
            `/u/${adminUser.subKey}/api/subs`,
            {
                method: 'POST',
                cookie: adminCookie,
                body: {
                    name: 'admin-sub',
                    source: 'local',
                    content:
                        'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@admin.example.com:8388#AdminNode',
                },
            },
        );
        expect(adminCreateSub.status).to.equal(201);

        const aliceCreateSub = await httpRequest(
            baseUrl,
            `/u/${aliceUser.subKey}/api/subs`,
            {
                method: 'POST',
                cookie: aliceCookie,
                body: {
                    name: 'alice-sub',
                    source: 'local',
                    content:
                        'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@alice.example.com:8388#AliceNode',
                },
            },
        );
        expect(aliceCreateSub.status).to.equal(201);

        const adminSubs = await httpRequest(
            baseUrl,
            `/u/${adminUser.subKey}/api/subs`,
            { cookie: adminCookie },
        );
        expect(adminSubs.status).to.equal(200);
        expect(adminSubs.json.data.map((s) => s.name)).to.deep.equal([
            'admin-sub',
        ]);

        const aliceSubs = await httpRequest(
            baseUrl,
            `/u/${aliceUser.subKey}/api/subs`,
            { cookie: aliceCookie },
        );
        expect(aliceSubs.status).to.equal(200);
        expect(aliceSubs.json.data.map((s) => s.name)).to.deep.equal([
            'alice-sub',
        ]);

        expect(
            fs.existsSync(path.join(dataDir, 'users', adminUser.id, 'sub-store.json')),
        ).to.equal(true);
        expect(
            fs.existsSync(path.join(dataDir, 'users', aliceUser.id, 'sub-store.json')),
        ).to.equal(true);
    });

    it('5. enforces security boundaries on /u/:subKey (download allowed, management APIs require matching session)', async function () {
        const unauthDownload = await httpRequest(
            baseUrl,
            `/u/${aliceUser.subKey}/download/alice-sub?target=JSON`,
        );
        expect(unauthDownload.status).to.equal(200);
        const nodes = JSON.parse(unauthDownload.text);
        expect(nodes).to.have.length(1);
        expect(nodes[0].name).to.equal('AliceNode');

        const unauthApi = await httpRequest(
            baseUrl,
            `/u/${aliceUser.subKey}/api/subs`,
        );
        expect(unauthApi.status).to.equal(401);

        const crossUserApi = await httpRequest(
            baseUrl,
            `/u/${aliceUser.subKey}/api/subs`,
            { cookie: adminCookie },
        );
        expect(crossUserApi.status).to.equal(401);
    });

    it('6. supports unified subscription links (/s/:token) for all-subs aggregation and single sub delegation', async function () {
        const createAllLink = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'Alice全聚合',
                sourceType: 'all',
                target: 'ClashMeta',
            },
        });
        expect(createAllLink.status).to.equal(201);
        unifiedAllToken = createAllLink.json.data.token;
        unifiedAllLinkId = createAllLink.json.data.id;

        const fetchClash = await httpRequest(baseUrl, `/s/${unifiedAllToken}`);
        expect(fetchClash.status).to.equal(200);
        expect(fetchClash.text).to.include('AliceNode');
        expect(fetchClash.text).to.not.include('AdminNode');

        const fetchJsonOverride = await httpRequest(
            baseUrl,
            `/s/${unifiedAllToken}/JSON`,
        );
        expect(fetchJsonOverride.status).to.equal(200);
        const overrideNodes = JSON.parse(fetchJsonOverride.text);
        expect(overrideNodes.map((n) => n.name)).to.deep.equal(['AliceNode']);

        const listLinks = await httpRequest(baseUrl, '/auth/api/links', {
            cookie: aliceCookie,
        });
        const matchedLink = listLinks.json.data.find(
            (l) => l.id === unifiedAllLinkId,
        );
        expect(matchedLink.accessCount).to.equal(2);

        const disableRes = await httpRequest(
            baseUrl,
            `/auth/api/links/${unifiedAllLinkId}`,
            {
                method: 'PATCH',
                cookie: aliceCookie,
                body: { enabled: false },
            },
        );
        expect(disableRes.status).to.equal(200);

        const disabledFetch = await httpRequest(
            baseUrl,
            `/s/${unifiedAllToken}`,
        );
        expect(disabledFetch.status).to.equal(404);

        const createSubLink = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'Alice单订阅',
                sourceType: 'sub',
                sourceName: 'alice-sub',
                target: 'JSON',
            },
        });
        expect(createSubLink.status).to.equal(201);
        unifiedSubToken = createSubLink.json.data.token;

        const fetchSubLink = await httpRequest(
            baseUrl,
            `/s/${unifiedSubToken}`,
        );
        expect(fetchSubLink.status).to.equal(200);
        expect(JSON.parse(fetchSubLink.text)[0].name).to.equal('AliceNode');
    });

    it('7. resolves native /share/ tokens across isolated users', async function () {
        const tokenRes = await httpRequest(
            baseUrl,
            `/u/${aliceUser.subKey}/api/token`,
            {
                method: 'POST',
                cookie: aliceCookie,
                body: {
                    payload: {
                        type: 'sub',
                        name: 'alice-sub',
                    },
                    options: {
                        mode: 'duration',
                        duration: '1d',
                        expiresIn: '1d',
                    },
                },
            },
        );
        expect(tokenRes.status).to.equal(200);
        aliceShareToken = tokenRes.json.data.token;

        const shareRes = await httpRequest(
            baseUrl,
            `/share/sub/alice-sub?token=${encodeURIComponent(aliceShareToken)}&target=JSON`,
        );
        expect(shareRes.status).to.equal(200);
        expect(JSON.parse(shareRes.text)[0].name).to.equal('AliceNode');
    });

    it('8. injects auth bootstrap into index.html even when index.html.gz exists and serves static assets', async function () {
        const indexRes = await httpRequest(baseUrl, '/', {
            cookie: aliceCookie,
            headers: {
                'Accept-Encoding': 'gzip',
            },
        });
        expect(indexRes.status).to.equal(200);
        expect(indexRes.headers.get('cache-control')).to.include('no-store');
        expect(indexRes.text).to.include('window.__SUB_STORE_AUTH__');
        expect(indexRes.text).to.include(aliceUser.subKey);
        expect(indexRes.text).to.include('"username":"alice"');

        const assetRes = await httpRequest(baseUrl, '/assets/app.js');
        expect(assetRes.status).to.equal(200);
        expect(assetRes.text).to.include('sub-store-frontend');
    });

    it('9. allows same-origin CORS mutations and rejects untrusted cross-origin requests', async function () {
        const sameOriginRes = await httpRequest(
            baseUrl,
            `/u/${aliceUser.subKey}/api/subs`,
            {
                method: 'POST',
                cookie: aliceCookie,
                headers: {
                    Origin: baseUrl,
                },
                body: {
                    name: 'alice-sub-2',
                    source: 'local',
                    content:
                        'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@alice2.example.com:8388#AliceNode2',
                },
            },
        );
        expect(sameOriginRes.status).to.equal(201);
        expect(sameOriginRes.headers.get('access-control-allow-origin')).to.equal(
            baseUrl,
        );

        const crossOriginRes = await httpRequest(
            baseUrl,
            `/u/${aliceUser.subKey}/api/subs`,
            {
                method: 'GET',
                cookie: aliceCookie,
                headers: {
                    Origin: 'https://evil.example',
                },
            },
        );
        expect(crossOriginRes.status).to.equal(403);
    });

    it('10. invalidates old sessions on password change and purges user storage on delete', async function () {
        const changeRes = await httpRequest(
            baseUrl,
            '/auth/api/me/password',
            {
                method: 'POST',
                cookie: aliceCookie,
                body: {
                    currentPassword: 'AlicePassword123',
                    newPassword: 'AliceNewPassword456',
                },
            },
        );
        expect(changeRes.status).to.equal(200);
        const newAliceCookie = changeRes.cookie;
        expect(newAliceCookie).to.include('sub_store_session=');

        const oldSessionCheck = await httpRequest(baseUrl, '/auth/api/me', {
            cookie: aliceCookie,
        });
        expect(oldSessionCheck.status).to.equal(401);

        const newSessionCheck = await httpRequest(baseUrl, '/auth/api/me', {
            cookie: newAliceCookie,
        });
        expect(newSessionCheck.status).to.equal(200);

        const deleteRes = await httpRequest(
            baseUrl,
            `/auth/api/admin/users/${aliceUser.id}`,
            {
                method: 'DELETE',
                cookie: adminCookie,
            },
        );
        expect(deleteRes.status).to.equal(200);

        expect(
            fs.existsSync(path.join(dataDir, 'users', aliceUser.id)),
        ).to.equal(false);

        const deletedSubLink = await httpRequest(
            baseUrl,
            `/s/${unifiedSubToken}`,
        );
        expect(deletedSubLink.status).to.equal(404);

        const deletedUserDownload = await httpRequest(
            baseUrl,
            `/u/${aliceUser.subKey}/download/alice-sub?target=JSON`,
        );
        expect(deletedUserDownload.status).to.equal(404);
    });

    it('11. lists node pool with disambiguated keys and isolates per-subscription errors', async function () {
        const subA = await httpRequest(baseUrl, '/api/subs', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: 'pool-a',
                displayName: '储备池A',
                source: 'local',
                content: [
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@a1.example.com:8388#HK-Original-01',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@a2.example.com:8388#HK-Original-01',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@a3.example.com:8388#JP-Tokyo',
                ].join('\n'),
            },
        });
        expect(subA.status).to.equal(201);

        const subB = await httpRequest(baseUrl, '/api/subs', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: 'pool-b',
                displayName: '储备池B',
                source: 'local',
                content:
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@b1.example.com:8388#SG-Node',
            },
        });
        expect(subB.status).to.equal(201);

        const subBroken = await httpRequest(baseUrl, '/api/subs', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: 'pool-broken',
                displayName: '异常订阅',
                source: 'remote',
                url: 'http://127.0.0.1:1/unreachable-sub',
            },
        });
        expect(subBroken.status).to.equal(201);

        const poolRes = await httpRequest(baseUrl, '/auth/api/nodes', {
            cookie: adminCookie,
        });
        expect(poolRes.status).to.equal(200);
        const subs = poolRes.json.data.subscriptions;
        const poolAGroup = subs.find((s) => s.name === 'pool-a');
        const poolBGroup = subs.find((s) => s.name === 'pool-b');
        const brokenGroup = subs.find((s) => s.name === 'pool-broken');

        expect(poolAGroup.status).to.equal('ok');
        expect(poolAGroup.nodes.map((n) => n.key)).to.deep.equal([
            'pool-a::HK-Original-01',
            'pool-a::HK-Original-01#2',
            'pool-a::JP-Tokyo',
        ]);
        expect(poolAGroup.nodes.map((n) => n.name)).to.deep.equal([
            'HK-Original-01',
            'HK-Original-01',
            'JP-Tokyo',
        ]);

        expect(poolBGroup.status).to.equal('ok');
        expect(poolBGroup.nodes.map((n) => n.key)).to.deep.equal([
            'pool-b::SG-Node',
        ]);

        expect(brokenGroup.status).to.equal('error');
        expect(brokenGroup.nodeCount).to.equal(0);
    });

    it('12. exports only checked nodes when selectionMode is selected and updates immediately on PATCH', async function () {
        const createRes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: '自选统一出口',
                sourceType: 'all',
                selectionMode: 'selected',
                selectedNodes: [],
            },
        });
        expect(createRes.status).to.equal(201);
        const link = createRes.json.data;

        // Empty selection returns empty list
        const emptyJson = await httpRequest(baseUrl, `/s/${link.token}/JSON`);
        expect(emptyJson.status).to.equal(200);
        expect(JSON.parse(emptyJson.text)).to.deep.equal([]);

        const emptyClash = await httpRequest(
            baseUrl,
            `/s/${link.token}/ClashMeta`,
        );
        expect(emptyClash.status).to.equal(200);

        // Select two specific nodes across pool-a and pool-b (including duplicate #2)
        const patchRes = await httpRequest(
            baseUrl,
            `/auth/api/links/${link.id}`,
            {
                method: 'PATCH',
                cookie: adminCookie,
                body: {
                    selectionMode: 'selected',
                    selectedNodes: [
                        'pool-a::HK-Original-01#2',
                        'pool-b::SG-Node',
                    ],
                },
            },
        );
        expect(patchRes.status).to.equal(200);

        const selectedJson = await httpRequest(
            baseUrl,
            `/s/${link.token}/JSON`,
        );
        expect(selectedJson.status).to.equal(200);
        const parsed = JSON.parse(selectedJson.text);
        expect(parsed.map((n) => n.name)).to.deep.equal([
            'HK-Original-01',
            'SG-Node',
        ]);
        expect(parsed.map((n) => n.server)).to.deep.equal([
            'a2.example.com',
            'b1.example.com',
        ]);

        const selectedClash = await httpRequest(
            baseUrl,
            `/s/${link.token}/ClashMeta`,
        );
        expect(selectedClash.status).to.equal(200);
        expect(selectedClash.text).to.include('HK-Original-01');
        expect(selectedClash.text).to.include('SG-Node');
        expect(selectedClash.text).to.not.include('JP-Tokyo');
    });

    it('13. exports all minus excludedNodes in all mode and auto-includes new subs', async function () {
        const createRes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: '全量排除出口',
                sourceType: 'all',
                selectionMode: 'all',
                excludedNodes: [
                    'admin-sub::AdminNode',
                    'pool-a::HK-Original-01',
                    'pool-a::HK-Original-01#2',
                ],
            },
        });
        expect(createRes.status).to.equal(201);
        const link = createRes.json.data;

        const firstExport = await httpRequest(baseUrl, `/s/${link.token}/JSON`);
        expect(firstExport.status).to.equal(200);
        expect(JSON.parse(firstExport.text).map((n) => n.name)).to.deep.equal([
            'JP-Tokyo',
            'SG-Node',
        ]);

        const subC = await httpRequest(baseUrl, '/api/subs', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: 'pool-c',
                displayName: '储备池C',
                source: 'local',
                content:
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@c1.example.com:8388#US-West',
            },
        });
        expect(subC.status).to.equal(201);

        const secondExport = await httpRequest(
            baseUrl,
            `/s/${link.token}/JSON`,
        );
        expect(secondExport.status).to.equal(200);
        expect(JSON.parse(secondExport.text).map((n) => n.name)).to.deep.equal([
            'JP-Tokyo',
            'SG-Node',
            'US-West',
        ]);
    });

    it('14. migrates selectedNodes and excludedNodes prefixes when renaming a subscription', async function () {
        const createRes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: '改名迁移测试出口',
                sourceType: 'all',
                selectionMode: 'selected',
                selectedNodes: ['pool-b::SG-Node'],
            },
        });
        expect(createRes.status).to.equal(201);
        const link = createRes.json.data;

        const renameRes = await httpRequest(baseUrl, '/api/sub/pool-b', {
            method: 'PATCH',
            cookie: adminCookie,
            body: {
                name: 'pool-b-renamed',
                displayName: '储备池B重命名',
            },
        });
        expect(renameRes.status).to.equal(200);

        const afterRenameExport = await httpRequest(
            baseUrl,
            `/s/${link.token}/JSON`,
        );
        expect(afterRenameExport.status).to.equal(200);
        expect(
            JSON.parse(afterRenameExport.text).map((n) => n.name),
        ).to.deep.equal(['SG-Node']);

        const linksRes = await httpRequest(baseUrl, '/auth/api/links', {
            cookie: adminCookie,
        });
        const updatedLink = linksRes.json.data.find((l) => l.id === link.id);
        expect(updatedLink.selectedNodes).to.deep.equal([
            'pool-b-renamed::SG-Node',
        ]);
    });

    it('15. serves real native frontend with auth JSON only (no legacy Shadow DOM widget)', async function () {
        const realFrontendDir = path.resolve(backendPath, '../frontend');
        const nativePort = await getFreePort();
        const nativeUrl = `http://127.0.0.1:${nativePort}`;
        const nativeChild = spawn(process.execPath, [bundlePath], {
            cwd: backendPath,
            env: {
                ...process.env,
                SUB_STORE_AUTH_ENABLED: 'true',
                SUB_STORE_BACKEND_MERGE: 'true',
                SUB_STORE_FRONTEND_BACKEND_PATH: '/',
                SUB_STORE_BACKEND_API_HOST: '127.0.0.1',
                SUB_STORE_BACKEND_API_PORT: `${nativePort}`,
                SUB_STORE_DATA_BASE_PATH: dataDir,
                SUB_STORE_FRONTEND_PATH: realFrontendDir,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        try {
            const deadline = Date.now() + 15000;
            let ready = false;
            while (Date.now() < deadline && !ready) {
                try {
                    const statusRes = await httpRequest(
                        nativeUrl,
                        '/auth/api/status',
                    );
                    if (statusRes.status === 200) {
                        ready = true;
                        break;
                    }
                } catch {
                    // wait for startup
                }
                await new Promise((r) => setTimeout(r, 150));
            }
            expect(ready, 'native frontend server failed to start').to.equal(
                true,
            );

            const loginRes = await httpRequest(nativeUrl, '/auth/api/login', {
                method: 'POST',
                body: {
                    username: 'admin',
                    password: 'AdminPassword123',
                },
            });
            expect(loginRes.status).to.equal(200);
            const nativeCookie = loginRes.cookie;

            const indexRes = await httpRequest(nativeUrl, '/', {
                cookie: nativeCookie,
            });
            expect(indexRes.status).to.equal(200);
            expect(indexRes.text).to.include('data-sub-store-console="native"');
            expect(indexRes.text).to.include('window.__SUB_STORE_AUTH__');
            expect(indexRes.text).to.not.include('sub-store-auth-widget');
            expect(indexRes.text).to.not.include('__ss_auth_uid');

            const cssRes = await httpRequest(nativeUrl, '/styles.css');
            expect(cssRes.status).to.equal(200);
            expect(cssRes.headers.get('content-type')).to.include('text/css');

            const jsRes = await httpRequest(nativeUrl, '/app.js');
            expect(jsRes.status).to.equal(200);
            expect(jsRes.text).to.include('/auth/api/nodes');
        } finally {
            if (nativeChild && nativeChild.exitCode === null) {
                nativeChild.kill();
                await new Promise((resolve) =>
                    nativeChild.once('exit', resolve),
                );
            }
        }
    });

    it('16. applies per-subscription nodePrefix in node pool preview and unified export without breaking checked node keys', async function () {
        const linksRes = await httpRequest(baseUrl, '/auth/api/links', {
            cookie: adminCookie,
        });
        const existingLink = linksRes.json.data.find(
            (l) => l.name === '改名迁移测试出口',
        );
        expect(existingLink).to.be.an('object');

        const patchPrefix1 = await httpRequest(
            baseUrl,
            '/api/sub/pool-b-renamed',
            {
                method: 'PATCH',
                cookie: adminCookie,
                body: { nodePrefix: '某某机场 | ' },
            },
        );
        expect(patchPrefix1.status).to.equal(200);

        const poolRes = await httpRequest(
            baseUrl,
            '/auth/api/nodes?sub=pool-b-renamed',
            { cookie: adminCookie },
        );
        expect(poolRes.status).to.equal(200);
        const subGroup = poolRes.json.data.subscriptions[0];
        expect(subGroup.nodePrefix).to.equal('某某机场 | ');
        expect(subGroup.nodes[0].name).to.equal('某某机场 | SG-Node');
        expect(subGroup.nodes[0].originalName).to.equal('SG-Node');
        expect(subGroup.nodes[0].key).to.equal('pool-b-renamed::SG-Node');

        const exportJson1 = await httpRequest(
            baseUrl,
            `/s/${existingLink.token}/JSON`,
        );
        expect(exportJson1.status).to.equal(200);
        expect(JSON.parse(exportJson1.text).map((n) => n.name)).to.deep.equal([
            '某某机场 | SG-Node',
        ]);

        const exportClash1 = await httpRequest(
            baseUrl,
            `/s/${existingLink.token}/ClashMeta`,
        );
        expect(exportClash1.status).to.equal(200);
        expect(exportClash1.text).to.include('某某机场 | SG-Node');

        const patchPrefix2 = await httpRequest(
            baseUrl,
            '/api/sub/pool-b-renamed',
            {
                method: 'PATCH',
                cookie: adminCookie,
                body: { nodePrefix: '[新前缀] ' },
            },
        );
        expect(patchPrefix2.status).to.equal(200);

        const exportJson2 = await httpRequest(
            baseUrl,
            `/s/${existingLink.token}/JSON`,
        );
        expect(exportJson2.status).to.equal(200);
        expect(JSON.parse(exportJson2.text).map((n) => n.name)).to.deep.equal([
            '[新前缀] SG-Node',
        ]);

        const clearPrefix = await httpRequest(
            baseUrl,
            '/api/sub/pool-b-renamed',
            {
                method: 'PATCH',
                cookie: adminCookie,
                body: { nodePrefix: '' },
            },
        );
        expect(clearPrefix.status).to.equal(200);

        const exportJson3 = await httpRequest(
            baseUrl,
            `/s/${existingLink.token}/JSON`,
        );
        expect(exportJson3.status).to.equal(200);
        expect(JSON.parse(exportJson3.text).map((n) => n.name)).to.deep.equal([
            'SG-Node',
        ]);
    });
});
