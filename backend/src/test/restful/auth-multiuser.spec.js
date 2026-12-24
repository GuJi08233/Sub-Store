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
    let poolAKeys;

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
        await startServer();
    });

    async function startServer() {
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
    }

    async function stopServer() {
        if (child && child.exitCode === null) {
            child.kill();
            await new Promise((resolve) => child.once('exit', resolve));
        }
    }

    after(async function () {
        await stopServer();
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
                    'trojan://demo@a4.example.com:443#HK-Original-01%232',
                    'trojan://demo@a5.example.com:443#HK-Original-01%232~',
                    'trojan://demo@a6.example.com:443#HK-Original-01',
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
        poolAKeys = poolAGroup.nodes.map((n) => n.key);
        expect(new Set(poolAKeys).size).to.equal(6);
        expect(poolAKeys[0]).to.equal('pool-a::HK-Original-01');
        expect(poolAKeys[2]).to.equal('pool-a::JP-Tokyo');
        expect(poolAGroup.nodes.map((n) => n.name)).to.deep.equal([
            'HK-Original-01',
            'HK-Original-01',
            'JP-Tokyo',
            'HK-Original-01#2',
            'HK-Original-01#2~',
            'HK-Original-01',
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

        // 只选第二个同名节点，不能连带选中原名带 #2 或 #2~ 的节点。
        const patchRes = await httpRequest(
            baseUrl,
            `/auth/api/links/${link.id}`,
            {
                method: 'PATCH',
                cookie: adminCookie,
                body: {
                    selectionMode: 'selected',
                    selectedNodes: [poolAKeys[1], 'pool-b::SG-Node'],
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
                    ...poolAKeys.filter((key) => key !== 'pool-a::JP-Tokyo'),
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

    it('17. supports per-user Telegram notify config, test push, traffic/expiry alerts, cooldown, and auto-recovery', async function () {
        const receivedMessages = [];
        const tgServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', (chunk) => {
                body += chunk;
            });
            req.on('end', () => {
                let parsed = null;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    // ignore
                }
                receivedMessages.push({
                    url: req.url,
                    body: parsed,
                });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, result: { message_id: receivedMessages.length } }));
            });
        });

        await new Promise((resolve) => tgServer.listen(0, '127.0.0.1', resolve));
        const tgPort = tgServer.address().port;
        const mockApiBase = `http://127.0.0.1:${tgPort}`;

        try {
            const initGet = await httpRequest(baseUrl, '/auth/api/notify', {
                cookie: adminCookie,
            });
            expect(initGet.status).to.equal(200);
            expect(initGet.json.data.enabled).to.equal(false);
            expect(initGet.json.data.hasBotToken).to.equal(false);

            const putCfg = await httpRequest(baseUrl, '/auth/api/notify', {
                method: 'PUT',
                cookie: adminCookie,
                body: {
                    enabled: true,
                    botToken: '123456:TEST-BOT-TOKEN-ABC',
                    chatId: '99887766',
                    apiBaseUrl: mockApiBase,
                    trafficThresholdPct: 85,
                    expireWarningDays: 3,
                    cooldownHours: 24,
                },
            });
            expect(putCfg.status).to.equal(200);
            expect(putCfg.json.data.hasBotToken).to.equal(true);
            expect(putCfg.json.data.botToken).to.equal(undefined);
            expect(putCfg.json.data.botTokenMasked).to.include('123456...');

            // Omitting botToken preserves saved token
            const putPartial = await httpRequest(baseUrl, '/auth/api/notify', {
                method: 'PUT',
                cookie: adminCookie,
                body: {
                    trafficThresholdPct: 80,
                },
            });
            expect(putPartial.status).to.equal(200);
            expect(putPartial.json.data.hasBotToken).to.equal(true);
            expect(putPartial.json.data.trafficThresholdPct).to.equal(80);

            const testPush = await httpRequest(baseUrl, '/auth/api/notify/test', {
                method: 'POST',
                cookie: adminCookie,
                body: {},
            });
            expect(testPush.status).to.equal(200);
            expect(receivedMessages).to.have.length(1);
            expect(receivedMessages[0].url).to.equal('/bot123456:TEST-BOT-TOKEN-ABC/sendMessage');
            expect(receivedMessages[0].body.chat_id).to.equal('99887766');
            expect(receivedMessages[0].body.text).to.include('测试成功');

            const twoDaysLaterSec = Math.floor((Date.now() + 2 * 86400000) / 1000);
            const sixtyDaysLaterSec = Math.floor((Date.now() + 60 * 86400000) / 1000);

            await httpRequest(baseUrl, '/api/subs', {
                method: 'POST',
                cookie: adminCookie,
                body: {
                    name: 'sub-alert-warn',
                    displayName: '告警测试机场',
                    source: 'local',
                    content: 'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@warn.example.com:8388#WarnNode',
                    subUserinfo: `upload=450; download=450; total=1000; expire=${twoDaysLaterSec}`,
                },
            });
            await httpRequest(baseUrl, '/api/subs', {
                method: 'POST',
                cookie: adminCookie,
                body: {
                    name: 'sub-alert-ok',
                    displayName: '健康测试机场',
                    source: 'local',
                    content: 'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@ok.example.com:8388#OkNode',
                    subUserinfo: `upload=100; download=100; total=1000; expire=${sixtyDaysLaterSec}`,
                },
            });

            const check1 = await httpRequest(baseUrl, '/auth/api/notify/check', {
                method: 'POST',
                cookie: adminCookie,
                body: {},
            });
            expect(check1.status).to.equal(200);
            expect(check1.json.data.alertsFound).to.equal(2);
            expect(check1.json.data.alertsSent).to.equal(2);
            expect(receivedMessages).to.have.length(2);
            expect(receivedMessages[1].body.text).to.include('告警测试机场');
            expect(receivedMessages[1].body.text).to.include('90.0%');
            expect(receivedMessages[1].body.text).to.include('天');
            expect(receivedMessages[1].body.text).to.not.include('健康测试机场');

            // Cooldown suppresses duplicate alerts
            const check2 = await httpRequest(baseUrl, '/auth/api/notify/check', {
                method: 'POST',
                cookie: adminCookie,
                body: {},
            });
            expect(check2.status).to.equal(200);
            expect(check2.json.data.alertsFound).to.equal(2);
            expect(check2.json.data.alertsSent).to.equal(0);
            expect(check2.json.data.skippedCooldown).to.equal(2);
            expect(receivedMessages).to.have.length(2);

            // Reset subscription to healthy -> clears alertHistory
            await httpRequest(baseUrl, '/api/sub/sub-alert-warn', {
                method: 'PATCH',
                cookie: adminCookie,
                body: {
                    subUserinfo: `upload=50; download=50; total=1000; expire=${sixtyDaysLaterSec}`,
                },
            });
            const checkHealthy = await httpRequest(baseUrl, '/auth/api/notify/check', {
                method: 'POST',
                cookie: adminCookie,
                body: {},
            });
            expect(checkHealthy.status).to.equal(200);
            expect(checkHealthy.json.data.alertsFound).to.equal(0);

            // Exceed threshold again -> triggers fresh alert after recovery
            await httpRequest(baseUrl, '/api/sub/sub-alert-warn', {
                method: 'PATCH',
                cookie: adminCookie,
                body: {
                    subUserinfo: `upload=500; download=450; total=1000; expire=${sixtyDaysLaterSec}`,
                },
            });
            const checkRecoveredAlert = await httpRequest(baseUrl, '/auth/api/notify/check', {
                method: 'POST',
                cookie: adminCookie,
                body: {},
            });
            expect(checkRecoveredAlert.status).to.equal(200);
            expect(checkRecoveredAlert.json.data.alertsFound).to.equal(1);
            expect(checkRecoveredAlert.json.data.alertsSent).to.equal(1);
            expect(receivedMessages).to.have.length(3);
            expect(receivedMessages[2].body.text).to.include('95.0%');
        } finally {
            await new Promise((resolve) => tgServer.close(resolve));
        }
    });

    it('18. validates and applies regex excludeFilter per-subscription and globally on original node names', async function () {
        const badSubRes = await httpRequest(baseUrl, '/api/subs', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: 'bad-regex-sub',
                source: 'local',
                content: 'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@bad.example.com:8388#Test',
                excludeFilter: '[unclosed',
            },
        });
        expect(badSubRes.status).to.equal(400);

        const badLinkRes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: 'bad-regex-link',
                sourceType: 'all',
                excludeFilter: '[unclosed',
            },
        });
        expect(badLinkRes.status).to.equal(400);

        const subRes = await httpRequest(baseUrl, '/api/subs', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: 'sub-filter-test',
                displayName: '过滤测试订阅',
                nodePrefix: '官网镜像 | ',
                excludeFilter: '流量|官网',
                source: 'local',
                content: [
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@f1.example.com:8388#香港 01',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@f2.example.com:8388#日本 01',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@f3.example.com:8388#剩余流量：88GB',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@f4.example.com:8388#官网地址：example.com',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@f5.example.com:8388#套餐重置日：15号',
                ].join('\n'),
            },
        });
        expect(subRes.status).to.equal(201);

        const poolRes = await httpRequest(
            baseUrl,
            '/auth/api/nodes?sub=sub-filter-test',
            { cookie: adminCookie },
        );
        expect(poolRes.status).to.equal(200);
        const subGroup = poolRes.json.data.subscriptions[0];
        expect(subGroup.excludeFilter).to.equal('流量|官网');
        expect(subGroup.filteredOutCount).to.equal(2);
        // nodePrefix containing "官网" must not trigger excludeFilter on valid nodes
        expect(subGroup.nodes.map((n) => n.name)).to.deep.equal([
            '官网镜像 | 香港 01',
            '官网镜像 | 日本 01',
            '官网镜像 | 套餐重置日：15号',
        ]);

        const linkRes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: '全量防杂项出口',
                sourceType: 'all',
                selectionMode: 'all',
                excludeFilter: '套餐|重置|切换',
            },
        });
        expect(linkRes.status).to.equal(201);
        const link = linkRes.json.data;

        const exportJson = await httpRequest(baseUrl, `/s/${link.token}/JSON`);
        expect(exportJson.status).to.equal(200);
        const exportedNames = JSON.parse(exportJson.text).map((n) => n.name);
        expect(exportedNames).to.include('官网镜像 | 香港 01');
        expect(exportedNames).to.include('官网镜像 | 日本 01');
        expect(exportedNames).to.not.include('官网镜像 | 剩余流量：88GB');
        expect(exportedNames).to.not.include('官网镜像 | 官网地址：example.com');
        expect(exportedNames).to.not.include('官网镜像 | 套餐重置日：15号');

        const exportClash = await httpRequest(
            baseUrl,
            `/s/${link.token}/ClashMeta`,
        );
        expect(exportClash.status).to.equal(200);
        expect(exportClash.text).to.include('官网镜像 | 香港 01');
        expect(exportClash.text).to.not.include('套餐重置日：15号');
    });

    it('19. supports hybrid subs mode (followed subs auto-include updates, unfollowed reserve ignores updates, per-node overrides & rename migration)', async function () {
        await httpRequest(baseUrl, '/api/subs', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: 'sub-follow-on',
                displayName: '跟随主力',
                source: 'local',
                content: [
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@fo1.example.com:8388#F-1',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@fo2.example.com:8388#F-2',
                ].join('\n'),
            },
        });

        await httpRequest(baseUrl, '/api/subs', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: 'sub-follow-off',
                displayName: '未跟随备用',
                source: 'local',
                content: [
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@rf1.example.com:8388#R-1',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@rf2.example.com:8388#R-2',
                ].join('\n'),
            },
        });

        const createRes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: '混合跟随出口',
                sourceType: 'all',
                selectionMode: 'subs',
                selectedSubs: ['sub-follow-on'],
                excludedNodes: ['sub-follow-on::F-2'],
                selectedNodes: ['sub-follow-off::R-1'],
            },
        });
        expect(createRes.status).to.equal(201);
        const link = createRes.json.data;

        const export1 = await httpRequest(baseUrl, `/s/${link.token}/JSON`);
        expect(export1.status).to.equal(200);
        expect(JSON.parse(export1.text).map((n) => n.name)).to.deep.equal([
            'F-1',
            'R-1',
        ]);

        // Both subscriptions receive a new node update
        await httpRequest(baseUrl, '/api/sub/sub-follow-on', {
            method: 'PATCH',
            cookie: adminCookie,
            body: {
                content: [
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@fo1.example.com:8388#F-1',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@fo2.example.com:8388#F-2',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@fo3.example.com:8388#F-3',
                ].join('\n'),
            },
        });
        await httpRequest(baseUrl, '/api/sub/sub-follow-off', {
            method: 'PATCH',
            cookie: adminCookie,
            body: {
                content: [
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@rf1.example.com:8388#R-1',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@rf2.example.com:8388#R-2',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@rf3.example.com:8388#R-3',
                ].join('\n'),
            },
        });

        const export2 = await httpRequest(baseUrl, `/s/${link.token}/JSON`);
        expect(export2.status).to.equal(200);
        expect(JSON.parse(export2.text).map((n) => n.name)).to.deep.equal([
            'F-1',
            'F-3',
            'R-1',
        ]);

        // Rename followed sub -> selectedSubs and excludedNodes must migrate seamlessly
        const renameRes = await httpRequest(baseUrl, '/api/sub/sub-follow-on', {
            method: 'PATCH',
            cookie: adminCookie,
            body: { name: 'sub-follow-on-v2' },
        });
        expect(renameRes.status).to.equal(200);

        const export3 = await httpRequest(baseUrl, `/s/${link.token}/JSON`);
        expect(export3.status).to.equal(200);
        expect(JSON.parse(export3.text).map((n) => n.name)).to.deep.equal([
            'F-1',
            'F-3',
            'R-1',
        ]);

        const linksRes = await httpRequest(baseUrl, '/auth/api/links', {
            cookie: adminCookie,
        });
        const migrated = linksRes.json.data.find((l) => l.id === link.id);
        expect(migrated.selectedSubs).to.deep.equal(['sub-follow-on-v2']);
        expect(migrated.excludedNodes).to.deep.equal(['sub-follow-on-v2::F-2']);
    });

    it('20. blocks non-admin script execution (Script Operator / Filter / Response Transformer) and hides server env meta from non-admin', async function () {
        const createBob = await httpRequest(baseUrl, '/auth/api/admin/users', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                username: 'bob',
                displayName: 'Bob',
                password: 'BobPassword123',
            },
        });
        expect(createBob.status).to.equal(201);
        const bobUser = createBob.json.data;

        const bobLogin = await httpRequest(baseUrl, '/auth/api/login', {
            method: 'POST',
            body: { username: 'bob', password: 'BobPassword123' },
        });
        expect(bobLogin.status).to.equal(200);
        const bobCookie = bobLogin.cookie;

        // Non-admin /api/utils/env must not expose server process/env metadata
        const bobEnvRes = await httpRequest(baseUrl, '/api/utils/env', {
            cookie: bobCookie,
        });
        expect(bobEnvRes.status).to.equal(200);
        expect(bobEnvRes.json.data.meta).to.equal(undefined);

        const adminEnvRes = await httpRequest(baseUrl, '/api/utils/env', {
            cookie: adminCookie,
        });
        expect(adminEnvRes.status).to.equal(200);
        expect(adminEnvRes.json.data.meta?.node).to.be.an('object');

        // Non-admin preview with Script Operator is blocked with 403
        const bobPreviewScript = await httpRequest(baseUrl, '/api/preview/sub', {
            method: 'POST',
            cookie: bobCookie,
            body: {
                name: 'bob-evil-preview',
                source: 'local',
                content:
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@bob.example.com:8388#BobNode',
                process: [
                    {
                        type: 'Script Operator',
                        args: {
                            mode: 'script',
                            content:
                                'function operator(proxies) { return proxies; }',
                        },
                    },
                ],
            },
        });
        expect(bobPreviewScript.status).to.equal(403);
        expect(bobPreviewScript.json?.error?.code).to.equal(
            'FORBIDDEN_SCRIPT_EXECUTION',
        );

        // Non-admin saved sub with Script Filter is blocked on download
        const bobCreateSub = await httpRequest(baseUrl, '/api/subs', {
            method: 'POST',
            cookie: bobCookie,
            body: {
                name: 'bob-script-sub',
                source: 'local',
                content:
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@bob.example.com:8388#BobNode',
                process: [
                    {
                        type: 'Script Filter',
                        args: {
                            mode: 'script',
                            content:
                                'function filter(proxies) { return proxies.map(() => true); }',
                        },
                    },
                ],
            },
        });
        expect(bobCreateSub.status).to.equal(201);

        const bobDownloadScript = await httpRequest(
            baseUrl,
            `/u/${bobUser.subKey}/download/bob-script-sub?target=JSON`,
        );
        expect(bobDownloadScript.status).to.equal(403);
        expect(bobDownloadScript.json?.error?.code).to.equal(
            'FORBIDDEN_SCRIPT_EXECUTION',
        );

        // Admin is still allowed to run Script Operator
        const adminPreviewScript = await httpRequest(
            baseUrl,
            '/api/preview/sub',
            {
                method: 'POST',
                cookie: adminCookie,
                body: {
                    name: 'admin-ok-preview',
                    source: 'local',
                    content:
                        'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@adm.example.com:8388#AdmNode',
                    process: [
                        {
                            type: 'Script Operator',
                            args: {
                                mode: 'script',
                                content:
                                    'function operator(proxies) { proxies[0].name = "RenamedByAdmin"; return proxies; }',
                            },
                        },
                    ],
                },
            },
        );
        expect(adminPreviewScript.status).to.equal(200);
        expect(adminPreviewScript.json.data.processed[0].name).to.equal(
            'RenamedByAdmin',
        );
    });

    it('21. blocks dangerous query overrides and path traversal on /s/:token and unauthenticated /u/:subKey', async function () {
        const createFileRes = await httpRequest(baseUrl, '/api/files', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: 'public-test-file',
                source: 'local',
                content: 'hello-file-content',
            },
        });
        expect(createFileRes.status).to.equal(201);

        const fileLinkRes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: '文件公开链',
                sourceType: 'file',
                sourceName: 'public-test-file',
            },
        });
        expect(fileLinkRes.status).to.equal(201);
        const fileToken = fileLinkRes.json.data.token;

        const subLinkRes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: '单订阅公开链',
                sourceType: 'sub',
                sourceName: 'admin-sub',
                target: 'JSON',
            },
        });
        expect(subLinkRes.status).to.equal(201);
        const subToken = subLinkRes.json.data.token;

        // Normal file link works
        const okFile = await httpRequest(baseUrl, `/s/${fileToken}`);
        expect(okFile.status).to.equal(200);
        expect(okFile.text).to.equal('hello-file-content');

        // File link cannot override sourceType/sourceName to read other subs or SSRF via fakeFile/url
        const overrideFileSource = await httpRequest(
            baseUrl,
            `/s/${fileToken}?type=mihomoProfile&sourceType=subscription&sourceName=admin-sub`,
        );
        expect(overrideFileSource.status).to.equal(400);
        expect(overrideFileSource.json?.error?.code).to.equal(
            'UNSUPPORTED_PUBLIC_QUERY_OVERRIDE',
        );

        const overrideFakeFile = await httpRequest(
            baseUrl,
            `/s/${fileToken}?fakeFile=1&url=http://127.0.0.1:1/secret`,
        );
        expect(overrideFakeFile.status).to.equal(400);

        // Sub link cannot SSRF via fakeSub/url/proxy
        const overrideFakeSub = await httpRequest(
            baseUrl,
            `/s/${subToken}?fakeSub=1&url=http://127.0.0.1:1/secret`,
        );
        expect(overrideFakeSub.status).to.equal(400);

        const overrideProxy = await httpRequest(
            baseUrl,
            `/s/${subToken}?proxy=http://127.0.0.1:7890`,
        );
        expect(overrideProxy.status).to.equal(400);

        // Unauthenticated /u/:subKey blocks override params on both /download and /api/file
        const subKeyFakeSub = await httpRequest(
            baseUrl,
            `/u/${adminUser.subKey}/download/admin-sub?fakeSub=1&url=http://127.0.0.1:1/`,
        );
        expect(subKeyFakeSub.status).to.equal(401);

        const subKeyFileTypeOverride = await httpRequest(
            baseUrl,
            `/u/${adminUser.subKey}/api/file/public-test-file?type=mihomoProfile&sourceType=subscription&sourceName=admin-sub`,
        );
        expect(subKeyFileTypeOverride.status).to.equal(401);

        // Path traversal under /u/:subKey is rejected
        const traversalRes = await httpRequest(
            baseUrl,
            `/u/${adminUser.subKey}/download/..%2fapi/subs`,
        );
        expect(traversalRes.status).to.equal(404);
    });

    it('22. enforces strict default CORS, blocks cross-site CSRF, and sets security headers', async function () {
        // Default upstream third-party origins must be blocked in auth mode unless explicitly configured
        const vercelOrigin = await httpRequest(baseUrl, '/auth/api/me', {
            cookie: adminCookie,
            headers: { Origin: 'https://sub-store.vercel.app' },
        });
        expect(vercelOrigin.status).to.equal(403);

        const stashHttpOrigin = await httpRequest(baseUrl, '/auth/api/me', {
            cookie: adminCookie,
            headers: { Origin: 'http://substore.stash' },
        });
        expect(stashHttpOrigin.status).to.equal(403);

        // Cross-site CSRF on state-changing GET /api/utils/backup & /api/utils/refresh is blocked
        const csrfBackup = await httpRequest(
            baseUrl,
            '/api/utils/backup?action=download',
            {
                cookie: adminCookie,
                headers: { 'Sec-Fetch-Site': 'cross-site' },
            },
        );
        expect(csrfBackup.status).to.equal(403);
        expect(csrfBackup.json?.error?.code).to.equal('CSRF_BLOCKED');

        const csrfRefresh = await httpRequest(baseUrl, '/api/utils/refresh', {
            cookie: adminCookie,
            headers: { 'Sec-Fetch-Site': 'cross-site' },
        });
        expect(csrfRefresh.status).to.equal(403);
        expect(csrfRefresh.json?.error?.code).to.equal('CSRF_BLOCKED');

        // Security headers are present on HTML and API responses
        const loginPageRes = await httpRequest(baseUrl, '/auth/login');
        expect(loginPageRes.status).to.equal(200);
        expect(loginPageRes.headers.get('x-content-type-options')).to.equal(
            'nosniff',
        );
        expect(loginPageRes.headers.get('x-frame-options')).to.equal('DENY');
        expect(loginPageRes.headers.get('referrer-policy')).to.equal(
            'no-referrer',
        );
        expect(loginPageRes.text).to.not.include('/?api=');
    });

    it('23. rejects ReDoS excludeFilter regexes while allowing normal patterns', async function () {
        for (const evilRegex of ['(a+)+$', '(a|aa)+', '([a-z]+)*$', '(a)\\1']) {
            const subRes = await httpRequest(baseUrl, '/api/subs', {
                method: 'POST',
                cookie: adminCookie,
                body: {
                    name: `redos-sub-${Math.random().toString(36).slice(2, 6)}`,
                    source: 'local',
                    content:
                        'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@r.example.com:8388#Node',
                    excludeFilter: evilRegex,
                },
            });
            expect(subRes.status, `expected 400 for ${evilRegex}`).to.equal(400);

            const linkRes = await httpRequest(baseUrl, '/auth/api/links', {
                method: 'POST',
                cookie: adminCookie,
                body: {
                    name: 'redos-link',
                    sourceType: 'all',
                    excludeFilter: evilRegex,
                },
            });
            expect(linkRes.status, `expected 400 for ${evilRegex}`).to.equal(
                400,
            );
        }

        const safeLookaheadRes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                name: '安全正则出口',
                sourceType: 'all',
                excludeFilter: '^(?:剩余|过期|官网).*',
            },
        });
        expect(safeLookaheadRes.status).to.equal(201);
    });

    it('24. blocks Telegram notify SSRF against private/loopback hosts for non-admin and cloud metadata for all users', async function () {
        const bobLogin = await httpRequest(baseUrl, '/auth/api/login', {
            method: 'POST',
            body: { username: 'bob', password: 'BobPassword123' },
        });
        expect(bobLogin.status).to.equal(200);
        const bobCookie = bobLogin.cookie;

        for (const blockedUrl of [
            'http://127.0.0.1:8080',
            'http://localhost:3001',
            'http://169.254.169.254',
            'http://10.0.0.1:8080',
            'http://redis:6379',
            'http://[::1]:8080',
        ]) {
            const putRes = await httpRequest(baseUrl, '/auth/api/notify', {
                method: 'PUT',
                cookie: bobCookie,
                body: {
                    apiBaseUrl: blockedUrl,
                },
            });
            expect(
                putRes.status,
                `expected non-admin PUT blocked for ${blockedUrl}`,
            ).to.equal(400);

            const testRes = await httpRequest(
                baseUrl,
                '/auth/api/notify/test',
                {
                    method: 'POST',
                    cookie: bobCookie,
                    body: {
                        botToken: '123456:TEST-TOKEN-BOB',
                        chatId: '12345',
                        apiBaseUrl: blockedUrl,
                    },
                },
            );
            expect(
                testRes.status,
                `expected non-admin test blocked for ${blockedUrl}`,
            ).to.equal(400);
        }

        const bobPrivateProxy = await httpRequest(baseUrl, '/auth/api/notify', {
            method: 'PUT',
            cookie: bobCookie,
            body: {
                proxy: 'http://127.0.0.1:7890',
            },
        });
        expect(bobPrivateProxy.status).to.equal(400);

        // Cloud metadata is blocked even for admin
        const adminMetadata = await httpRequest(baseUrl, '/auth/api/notify', {
            method: 'PUT',
            cookie: adminCookie,
            body: {
                apiBaseUrl: 'http://169.254.169.254',
            },
        });
        expect(adminMetadata.status).to.equal(400);
    });

    it('25. ignores spoofed X-Forwarded-For headers when enforcing login rate limit', async function () {
        for (let i = 0; i < 10; i++) {
            const failRes = await httpRequest(baseUrl, '/auth/api/login', {
                method: 'POST',
                headers: {
                    'X-Forwarded-For': `203.0.113.${i + 1}`,
                },
                body: {
                    username: 'bob',
                    password: 'WrongPassword!',
                },
            });
            expect(failRes.status).to.equal(401);
        }

        const blockedRes = await httpRequest(baseUrl, '/auth/api/login', {
            method: 'POST',
            headers: {
                'X-Forwarded-For': '198.51.100.99',
            },
            body: {
                username: 'bob',
                password: 'BobPassword123',
            },
        });
        expect(blockedRes.status).to.equal(429);
        expect(blockedRes.json?.error?.code).to.equal('TOO_MANY_ATTEMPTS');
    });

    it('26. parses and renames local subscription nodes via authenticated API', async function () {
        const unauthParse = await httpRequest(
            baseUrl,
            '/auth/api/local-nodes/parse',
            {
                method: 'POST',
                body: { content: 'ss://YWVzLTEyOC1nY206cGFzcw==@1.2.3.4:8388#HK' },
            },
        );
        expect(unauthParse.status).to.equal(401);

        const unauthRename = await httpRequest(
            baseUrl,
            '/auth/api/local-nodes/rename',
            {
                method: 'POST',
                body: {
                    raw: 'ss://YWVzLTEyOC1nY206cGFzcw==@1.2.3.4:8388#HK',
                    name: 'HK-New',
                },
            },
        );
        expect(unauthRename.status).to.equal(401);

        const vmessPayload = Buffer.from(
            JSON.stringify({
                v: '2',
                ps: 'PopVPN US',
                add: '185.204.1.10',
                port: '443',
                id: '11111111-2222-3333-4444-555555555555',
                aid: '0',
                scy: 'auto',
                net: 'ws',
                type: 'none',
                host: 'cdn.example.com',
                path: '/ws',
                tls: 'tls',
            }),
        ).toString('base64');
        const vmessLine = `vmess://${vmessPayload}`;
        const ssLine =
            'ss://YWVzLTEyOC1nY206cGFzcw==@2.3.4.5:8388#%E9%A6%99%E6%B8%AF01';

        const parseRes = await httpRequest(
            baseUrl,
            '/auth/api/local-nodes/parse',
            {
                method: 'POST',
                cookie: adminCookie,
                body: {
                    content: `${vmessLine}\n# invalid line\n${ssLine}`,
                },
            },
        );
        expect(parseRes.status).to.equal(200);
        expect(parseRes.json?.data?.items).to.have.lengthOf(2);
        expect(parseRes.json?.data?.invalidLines).to.have.lengthOf(1);
        expect(parseRes.json?.data?.items[0]?.name).to.equal('PopVPN US');
        expect(parseRes.json?.data?.items[0]?.type).to.equal('vmess');
        expect(parseRes.json?.data?.items[1]?.name).to.equal('香港01');
        expect(parseRes.json?.data?.items[1]?.type).to.equal('ss');

        const renameRes = await httpRequest(
            baseUrl,
            '/auth/api/local-nodes/rename',
            {
                method: 'POST',
                cookie: adminCookie,
                body: {
                    raw: vmessLine,
                    name: '美国 洛杉矶',
                },
            },
        );
        expect(renameRes.status).to.equal(200);
        expect(renameRes.json?.data?.item?.name).to.equal('美国 洛杉矶');
        expect(renameRes.json?.data?.item?.server).to.equal('185.204.1.10');
        expect(renameRes.json?.data?.item?.raw).to.match(/^vmess:\/\//);

        const badRenameRes = await httpRequest(
            baseUrl,
            '/auth/api/local-nodes/rename',
            {
                method: 'POST',
                cookie: adminCookie,
                body: {
                    raw: vmessLine,
                    name: '   ',
                },
            },
        );
        expect(badRenameRes.status).to.equal(400);
    });

    function collisionContent(names) {
        return names
            .map(
                (name, i) =>
                    `trojan://demo@n${
                        i + 1
                    }.collision.example:443#${encodeURIComponent(name)}`,
            )
            .join('\n');
    }

    let poolCookie;

    async function poolRequest(url, method, body) {
        const res = await httpRequest(baseUrl, url, {
            method,
            body,
            cookie: poolCookie,
        });
        expect(res.status, url).to.equal(method === 'POST' ? 201 : 200);
        return res.json.data;
    }

    async function createPool(name, names) {
        // 每个用例独立启动，隔离其他测试的远程订阅和登录限流状态。
        await stopServer();
        dataDir = fs.mkdtempSync(path.join(tempRoot, 'pool-'));
        await startServer();
        const setup = await httpRequest(baseUrl, '/auth/api/setup', {
            method: 'POST',
            body: { username: name, password: 'Local-demo-only-393' },
        });
        expect(setup.status).to.equal(201);
        poolCookie = setup.cookie;
        await poolRequest('/api/subs', 'POST', {
            name,
            source: 'local',
            content: collisionContent(names),
        });
    }

    async function collisionLinks(sub, key) {
        const links = {};
        for (const mode of ['selected', 'all', 'subs']) {
            links[mode] = await poolRequest('/auth/api/links', 'POST', {
                name: sub + '-' + mode,
                selectionMode: mode,
                selectedSubs: mode === 'subs' ? [sub] : [],
                [mode === 'selected' ? 'selectedNodes' : 'excludedNodes']: [
                    key,
                ],
            });
        }
        return links;
    }

    async function checkCollisionExports(links, selected, remaining) {
        for (const [mode, link] of Object.entries(links)) {
            const res = await httpRequest(baseUrl, `/s/${link.token}/JSON`);
            expect(res.status).to.equal(200);
            const servers = res.json.map((n) => n.server);
            const expected = mode === 'selected' ? selected : remaining;
            expect(servers, mode).to.deep.equal(
                expected.map((i) => `n${i}.collision.example`),
            );
        }
    }

    it('27. preserves legacy selections and exclusions on disk before the first console visit', async function () {
        await createPool('legacy', ['HK', 'HK', 'HK#2']);
        const links = await collisionLinks('legacy', 'legacy::HK#2');

        // 直接装入旧版持久化格式，重启后先访问公开链接。
        await stopServer();
        const file = path.join(dataDir, 'auth.json');
        const auth = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const [mode, { id }] of Object.entries(links)) {
            const stored = auth.customLinks.find((link) => link.id === id);
            stored[mode === 'selected' ? 'selectedNodes' : 'excludedNodes'] = [
                'legacy::HK#2',
            ];
        }
        fs.writeFileSync(file, JSON.stringify(auth));
        await startServer();
        await checkCollisionExports(links, [2, 3], [1]);

        const { subscriptions } = await poolRequest(
            '/auth/api/nodes?sub=legacy',
        );
        const keys = subscriptions[0].nodes.slice(1).map((node) => node.key);
        for (const [mode, { id }] of Object.entries(links)) {
            const link = await poolRequest('/auth/api/links/' + id);
            expect(
                mode === 'selected' ? link.selectedNodes : link.excludedNodes,
            ).to.have.members(keys);
        }
    });

    it('28. keeps saved node identities across literal name additions, removals and subscription rename', async function () {
        const names = ['HK', 'HK', 'HK#2'];
        await createPool('stable', names);
        async function getKeys() {
            const pool = await poolRequest('/auth/api/nodes?sub=stable');
            return pool.subscriptions[0].nodes.map((n) => n.key);
        }
        const keys = await getKeys();
        const links = await collisionLinks('stable', keys[1]);
        await checkCollisionExports(links, [2], [1, 3]);
        const literal = await poolRequest('/auth/api/links', 'POST', {
            selectionMode: 'selected',
            selectedNodes: [keys[2]],
        });
        for (const next of [
            [...names, 'HK#2~', 'HK#2~~', keys[1]],
            ['HK', 'HK'],
            names,
        ]) {
            await poolRequest('/api/sub/stable', 'PATCH', {
                content: collisionContent(next),
            });
            const updated = await getKeys();
            expect(updated[1]).to.equal(keys[1]);
            expect(new Set(updated).size).to.equal(next.length);
            await checkCollisionExports(
                links,
                [2],
                next.map((_, i) => i + 1).filter((i) => i !== 2),
            );
            await checkCollisionExports(
                { selected: literal },
                next.length > 2 ? [3] : [],
            );
        }
        await poolRequest('/api/sub/stable', 'PATCH', { name: 'renamed' });
        await checkCollisionExports(links, [2], [1, 3]);
    });

    it('29. resolves the transitional tilde key once before a real matching name appears', async function () {
        await createPool('tilde', ['HK', 'HK', 'HK#2']);
        const key = 'tilde::HK#2~';
        const links = await collisionLinks('tilde', key);
        const pool = await poolRequest('/auth/api/nodes');
        const duplicate = pool.subscriptions[0].nodes[1].key;
        expect(pool.nodeKeyMigrations).to.deep.equal({
            selectedNodes: [[key, [duplicate]]],
            excludedNodes: [[key, [duplicate]]],
        });
        await poolRequest('/api/sub/tilde', 'PATCH', {
            content: collisionContent(['HK', 'HK', 'HK#2', 'HK#2~']),
        });
        await checkCollisionExports(links, [2], [1, 3, 4]);
    });

    it('30. withholds ambiguous tilde selections if the literal arrived before migration', async function () {
        await createPool('ambiguous', ['HK', 'HK', 'HK#2', 'HK#2~']);
        const links = await collisionLinks('ambiguous', 'ambiguous::HK#2~');
        await checkCollisionExports(links, [], [1, 3]);
        const saved = await poolRequest('/auth/api/links/' + links.selected.id);
        expect(saved.selectedNodes).to.deep.equal(['::0::ambiguous::"HK#2~"']);
        await poolRequest('/api/sub/ambiguous', 'PATCH', {
            content: collisionContent(['HK', 'HK', 'HK#2']),
        });
        await checkCollisionExports(links, [], [1, 3]);
    });
});
