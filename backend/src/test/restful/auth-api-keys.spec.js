import { expect } from 'chai';
import { after, before, describe, it } from 'mocha';
import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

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

function sha256Hex(text) {
    return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function makeClashYaml(proxies) {
    const lines = ['proxies:'];
    for (const p of proxies) {
        lines.push(`  - ${JSON.stringify(p)}`);
    }
    return lines.join('\n');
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

describe('per-user scoped API keys e2e (P0-P4 + refinements)', function () {
    this.timeout(45000);

    let tempRoot;
    let dataDir;
    let baseUrl;
    let port;
    let child;

    let adminCookie;
    let aliceUser;
    let aliceCookie;
    let bobCookie;

    let aliceLinkA;
    let aliceLinkB;
    let bobLink;

    let subAKeyId;
    let subAKeySecret;
    let remoteKeyId;
    let remoteKeySecret;
    let linkAKeyId;
    let linkAKeySecret;
    let fullKeyId;
    let fullKeySecret;

    const initialRemoteUrl =
        'https://provider.example.com/sub?token=super-secret-token';
    const updatedRemoteUrl =
        'https://provider2.example.com/api/sub?token=new-secret-token';

    const initialSubAYaml = makeClashYaml([
        {
            name: 'NodeA1',
            type: 'ss',
            server: 'a1.example.com',
            port: 8388,
            cipher: 'aes-128-gcm',
            password: 'password1',
        },
        {
            name: 'NodeA2',
            type: 'ss',
            server: 'a2.example.com',
            port: 8389,
            cipher: 'aes-128-gcm',
            password: 'password2',
        },
    ]);

    const dupSubYaml = makeClashYaml([
        {
            name: 'DupNode',
            type: 'ss',
            server: 'd1.example.com',
            port: 8388,
            cipher: 'aes-128-gcm',
            password: 'p1',
        },
        {
            name: 'DupNode',
            type: 'ss',
            server: 'd2.example.com',
            port: 8389,
            cipher: 'aes-128-gcm',
            password: 'p2',
        },
        {
            name: 'UniqueNode',
            type: 'ss',
            server: 'u.example.com',
            port: 8390,
            cipher: 'aes-128-gcm',
            password: 'p3',
        },
    ]);

    before(async function () {
        if (!fs.existsSync(bundlePath)) {
            const build = spawnSync(process.execPath, ['bundle-esbuild.js'], {
                cwd: backendPath,
                encoding: 'utf8',
            });
            expect(build.status, build.stderr).to.equal(0);
        }

        tempRoot = fs.mkdtempSync(
            path.join(os.tmpdir(), 'sub-store-apikey-e2e-'),
        );
        dataDir = path.join(tempRoot, 'data');
        fs.mkdirSync(dataDir, { recursive: true });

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

        const setupRes = await httpRequest(baseUrl, '/auth/api/setup', {
            method: 'POST',
            body: {
                username: 'admin',
                displayName: 'Admin',
                password: 'AdminPassword123',
            },
        });
        expect(setupRes.status).to.equal(201);
        adminCookie = setupRes.cookie;

        const aliceCreate = await httpRequest(baseUrl, '/auth/api/admin/users', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                username: 'alice',
                displayName: 'Alice',
                password: 'AlicePassword123',
            },
        });
        expect(aliceCreate.status).to.equal(201);
        aliceUser = aliceCreate.json.data;

        const bobCreate = await httpRequest(baseUrl, '/auth/api/admin/users', {
            method: 'POST',
            cookie: adminCookie,
            body: {
                username: 'bob',
                displayName: 'Bob',
                password: 'BobPassword123',
            },
        });
        expect(bobCreate.status).to.equal(201);

        const aliceLogin = await httpRequest(baseUrl, '/auth/api/login', {
            method: 'POST',
            body: { username: 'alice', password: 'AlicePassword123' },
        });
        expect(aliceLogin.status).to.equal(200);
        aliceCookie = aliceLogin.cookie;

        const bobLogin = await httpRequest(baseUrl, '/auth/api/login', {
            method: 'POST',
            body: { username: 'bob', password: 'BobPassword123' },
        });
        expect(bobLogin.status).to.equal(200);
        bobCookie = bobLogin.cookie;

        for (const sub of [
            {
                name: 'sub-a',
                displayName: 'PopVPN',
                source: 'local',
                content: initialSubAYaml,
                process: [
                    {
                        type: 'Flag Operator',
                        args: { mode: 'add', tw: 'tw' },
                        id: 'op-1',
                        disabled: true,
                    },
                ],
            },
            {
                name: 'sub-b',
                displayName: '机场B',
                source: 'local',
                content:
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@b.example.com:8388#NodeB',
            },
            {
                name: 'sub-uri',
                displayName: 'URI本地池',
                source: 'local',
                content:
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@u1.example.com:8388#UriNode1',
            },
            {
                name: 'sub-dup',
                displayName: '重名订阅',
                source: 'local',
                content: dupSubYaml,
            },
            {
                name: 'remote-sub',
                displayName: '远程机场',
                source: 'remote',
                url: initialRemoteUrl,
            },
        ]) {
            const res = await httpRequest(baseUrl, '/api/subs', {
                method: 'POST',
                cookie: aliceCookie,
                body: sub,
            });
            expect(res.status).to.equal(201);
        }

        const linkARes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: aliceCookie,
            body: { name: 'link-a', sourceType: 'all', selectionMode: 'all' },
        });
        expect(linkARes.status).to.equal(201);
        aliceLinkA = linkARes.json.data;

        const linkBRes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: aliceCookie,
            body: { name: 'link-b', sourceType: 'all', selectionMode: 'all' },
        });
        expect(linkBRes.status).to.equal(201);
        aliceLinkB = linkBRes.json.data;

        const bobSubRes = await httpRequest(baseUrl, '/api/subs', {
            method: 'POST',
            cookie: bobCookie,
            body: {
                name: 'bob-sub',
                displayName: 'Bob机场',
                source: 'local',
                content:
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@bob.example.com:8388#BobNode',
            },
        });
        expect(bobSubRes.status).to.equal(201);

        const bobLinkRes = await httpRequest(baseUrl, '/auth/api/links', {
            method: 'POST',
            cookie: bobCookie,
            body: { name: 'bob-link', sourceType: 'all', selectionMode: 'all' },
        });
        expect(bobLinkRes.status).to.equal(201);
        bobLink = bobLinkRes.json.data;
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

    it('1. validates API key permissions, allowedFields, split rate limits, and allowedIps', async function () {
        const emptyRes = await httpRequest(baseUrl, '/auth/api/keys', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'empty-key',
                permissions: {
                    subs: { mode: 'none', names: [], actions: [] },
                    links: { mode: 'none', ids: [], actions: [] },
                },
            },
        });
        expect(emptyRes.status).to.equal(400);

        const badField = await httpRequest(baseUrl, '/auth/api/keys', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'bad-field',
                permissions: {
                    subs: {
                        mode: 'selected',
                        names: ['sub-a'],
                        actions: ['write'],
                        allowedFields: ['process'],
                    },
                    links: { mode: 'none', ids: [], actions: [] },
                },
            },
        });
        expect(badField.status).to.equal(400);

        const badIp = await httpRequest(baseUrl, '/auth/api/keys', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'bad-ip',
                allowedIps: ['999.999.1.1/24'],
                permissions: {
                    subs: {
                        mode: 'selected',
                        names: ['sub-a'],
                        actions: ['read'],
                    },
                    links: { mode: 'none', ids: [], actions: [] },
                },
            },
        });
        expect(badIp.status).to.equal(400);

        const badReadLimit = await httpRequest(baseUrl, '/auth/api/keys', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'bad-read-limit',
                readRateLimitPerHour: 0,
                permissions: {
                    subs: {
                        mode: 'selected',
                        names: ['sub-a'],
                        actions: ['read'],
                    },
                    links: { mode: 'none', ids: [], actions: [] },
                },
            },
        });
        expect(badReadLimit.status).to.equal(400);

        const otherUsersLink = await httpRequest(baseUrl, '/auth/api/keys', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'bad-link',
                permissions: {
                    subs: { mode: 'none', names: [], actions: [] },
                    links: {
                        mode: 'selected',
                        ids: [bobLink.id],
                        actions: ['read'],
                    },
                },
            },
        });
        expect(otherUsersLink.status).to.equal(400);
    });

    it('2. returns plaintext secret once with default write=60/h, read=600/h, and empty allowedIps', async function () {
        const res = await httpRequest(baseUrl, '/auth/api/keys', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'sub-a-only',
                permissions: {
                    subs: {
                        mode: 'selected',
                        names: ['sub-a'],
                        actions: ['read', 'write'],
                    },
                    links: { mode: 'none', ids: [], actions: [] },
                },
            },
        });
        expect(res.status).to.equal(201);
        expect(res.json.data.secret).to.match(/^ssak_[A-Za-z0-9_-]{40,}$/);
        expect(res.json.data.keyHash).to.equal(undefined);
        expect(res.json.data.writeRateLimitPerHour).to.equal(60);
        expect(res.json.data.readRateLimitPerHour).to.equal(600);
        expect(res.json.data.allowedIps).to.deep.equal([]);
        expect(res.json.data.permissions.subs.allowedFields).to.deep.equal([]);
        subAKeyId = res.json.data.id;
        subAKeySecret = res.json.data.secret;

        const remoteRes = await httpRequest(baseUrl, '/auth/api/keys', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'remote-only',
                permissions: {
                    subs: {
                        mode: 'selected',
                        names: ['remote-sub'],
                        actions: ['read', 'write'],
                    },
                    links: { mode: 'none', ids: [], actions: [] },
                },
            },
        });
        expect(remoteRes.status).to.equal(201);
        remoteKeyId = remoteRes.json.data.id;
        remoteKeySecret = remoteRes.json.data.secret;

        const rawAuthFile = fs.readFileSync(
            path.join(dataDir, 'auth.json'),
            'utf-8',
        );
        expect(rawAuthFile).to.not.include(subAKeySecret);
        expect(rawAuthFile).to.not.include(remoteKeySecret);
    });

    it('3. redacts local content and remote url plaintext on GET /api/sub/:name, /api/subs, and /auth/api/nodes', async function () {
        // Local sub
        const localGet = await httpRequest(baseUrl, '/api/sub/sub-a', {
            headers: { Authorization: `Bearer ${subAKeySecret}` },
        });
        expect(localGet.status).to.equal(200);
        const expectedHash = sha256Hex(initialSubAYaml);
        expect(localGet.headers.get('etag')).to.equal(`"${expectedHash}"`);
        expect(localGet.json.data).to.not.have.property('content');
        expect(localGet.json.data.contentHash).to.equal(expectedHash);
        expect(localGet.json.data.contentLength).to.equal(
            Buffer.byteLength(initialSubAYaml, 'utf8'),
        );
        expect(localGet.json.data.nodeCount).to.equal(2);
        expect(localGet.json.data.process).to.have.length(1);

        // Remote sub
        const remoteGet = await httpRequest(baseUrl, '/api/sub/remote-sub', {
            headers: { Authorization: `Bearer ${remoteKeySecret}` },
        });
        expect(remoteGet.status).to.equal(200);
        const expectedUrlHash = sha256Hex(initialRemoteUrl);
        expect(remoteGet.headers.get('etag')).to.equal(`"${expectedUrlHash}"`);
        expect(remoteGet.json.data).to.not.have.property('url');
        expect(remoteGet.json.data).to.not.have.property('content');
        expect(remoteGet.json.data.host).to.equal('provider.example.com');
        expect(remoteGet.json.data.urlHash).to.equal(expectedUrlHash);
        expect(remoteGet.text).to.not.include('super-secret-token');

        // /api/subs list also redacted
        const remoteList = await httpRequest(baseUrl, '/api/subs', {
            headers: { 'X-API-Key': remoteKeySecret },
        });
        expect(remoteList.status).to.equal(200);
        expect(remoteList.json.data[0]).to.not.have.property('url');
        expect(remoteList.json.data[0].host).to.equal('provider.example.com');
        expect(remoteList.text).to.not.include('super-secret-token');

        // /auth/api/nodes also redacted for API key
        const remoteNodes = await httpRequest(
            baseUrl,
            '/auth/api/nodes?sub=remote-sub',
            { headers: { Authorization: `Bearer ${remoteKeySecret}` } },
        );
        expect(remoteNodes.status).to.equal(200);
        expect(remoteNodes.text).to.not.include('super-secret-token');
        expect(remoteNodes.json.data.subscriptions[0].host).to.equal(
            'provider.example.com',
        );
        expect(remoteNodes.json.data.subscriptions[0].urlHash).to.equal(
            expectedUrlHash,
        );

        // Cookie session GET keeps full content & url unchanged
        const cookieLocal = await httpRequest(baseUrl, '/api/sub/sub-a', {
            cookie: aliceCookie,
        });
        expect(cookieLocal.json.data.content).to.equal(initialSubAYaml);
        const cookieRemote = await httpRequest(baseUrl, '/api/sub/remote-sub', {
            cookie: aliceCookie,
        });
        expect(cookieRemote.json.data.url).to.equal(initialRemoteUrl);
    });

    it('4. enforces per-type PATCH field allowlist + opt-in allowedFields + YAML/URL validation + 8MB/413', async function () {
        const initialHash = sha256Hex(initialSubAYaml);
        const initialUrlHash = sha256Hex(initialRemoteUrl);

        // Local selected key: url/displayName/prefix/exclude rejected 400
        for (const badBody of [
            { url: 'https://evil.example.com/sub' },
            { displayName: 'Tampered' },
            { content: initialSubAYaml, name: 'renamed' },
            { content: initialSubAYaml, nodePrefix: 'X-' },
            { content: initialSubAYaml, excludeFilter: '.*' },
        ]) {
            const res = await httpRequest(baseUrl, '/api/sub/sub-a', {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${subAKeySecret}` },
                body: badBody,
            });
            expect(res.status, JSON.stringify(badBody)).to.equal(400);
            expect(res.json.error.code).to.equal('INVALID_SCOPED_PATCH_FIELDS');
        }

        // Remote selected key: content/displayName rejected 400 by default
        for (const badBody of [
            { content: initialSubAYaml },
            { displayName: 'Nope' },
            { url: 'not-a-valid-url' },
        ]) {
            const res = await httpRequest(baseUrl, '/api/sub/remote-sub', {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${remoteKeySecret}` },
                body: badBody,
            });
            expect(res.status, JSON.stringify(badBody)).to.equal(400);
        }

        // Remote selected key: stale If-Match -> 409
        const remoteConflict = await httpRequest(
            baseUrl,
            '/api/sub/remote-sub',
            {
                method: 'PATCH',
                headers: {
                    Authorization: `Bearer ${remoteKeySecret}`,
                    'If-Match': '"wrong-etag"',
                },
                body: { url: updatedRemoteUrl },
            },
        );
        expect(remoteConflict.status).to.equal(409);

        // Remote selected key: url PATCH succeeds & response hides plaintext url
        const remoteOk = await httpRequest(baseUrl, '/api/sub/remote-sub', {
            method: 'PATCH',
            headers: {
                Authorization: `Bearer ${remoteKeySecret}`,
                'If-Match': `"${initialUrlHash}"`,
            },
            body: { url: updatedRemoteUrl },
        });
        expect(remoteOk.status).to.equal(200);
        expect(remoteOk.json.data.host).to.equal('provider2.example.com');
        expect(remoteOk.json.data.urlHash).to.equal(sha256Hex(updatedRemoteUrl));
        expect(remoteOk.text).to.not.include('new-secret-token');

        // Enable opt-in extra fields (displayName, nodePrefix) on remote key
        const grantFields = await httpRequest(
            baseUrl,
            `/auth/api/keys/${remoteKeyId}`,
            {
                method: 'PATCH',
                cookie: aliceCookie,
                body: {
                    permissions: {
                        subs: {
                            mode: 'selected',
                            names: ['remote-sub'],
                            actions: ['read', 'write'],
                            allowedFields: ['displayName', 'nodePrefix'],
                        },
                        links: { mode: 'none', ids: [], actions: [] },
                    },
                },
            },
        );
        expect(grantFields.status).to.equal(200);

        const grantedOk = await httpRequest(baseUrl, '/api/sub/remote-sub', {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${remoteKeySecret}` },
            body: { displayName: '远程机场-改', nodePrefix: '[R] ' },
        });
        expect(grantedOk.status).to.equal(200);
        expect(grantedOk.json.data.displayName).to.equal('远程机场-改');

        // Unchecked excludeFilter is still rejected 400
        const deniedExclude = await httpRequest(
            baseUrl,
            '/api/sub/remote-sub',
            {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${remoteKeySecret}` },
                body: { excludeFilter: '流量' },
            },
        );
        expect(deniedExclude.status).to.equal(400);

        // Local YAML validation failures leave old content unchanged
        for (const invalidYaml of [
            'proxies: [invalid: yaml: :::',
            'name: not-a-proxies-doc',
            'proxies: []',
            'proxies:\n  - {name: NoPort, type: ss, server: 1.2.3.4}',
        ]) {
            const res = await httpRequest(baseUrl, '/api/sub/sub-a', {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${subAKeySecret}` },
                body: { content: invalidYaml },
            });
            expect(res.status, invalidYaml).to.equal(400);
        }

        const stillInitial = await httpRequest(baseUrl, '/api/sub/sub-a', {
            headers: { Authorization: `Bearer ${subAKeySecret}` },
        });
        expect(stillInitial.json.data.contentHash).to.equal(initialHash);

        // Multi-MB valid YAML (~1000 proxies > 1.5MB) succeeds
        const bigProxies = [];
        for (let i = 0; i < 1000; i++) {
            bigProxies.push({
                name: `PopNode-${i}`,
                type: 'ss',
                server: `n${i}.example.com`,
                port: 10000 + i,
                cipher: 'aes-128-gcm',
                password: 'p'.repeat(1600),
            });
        }
        const bigYaml = makeClashYaml(bigProxies);
        const bigPatch = await httpRequest(baseUrl, '/api/sub/sub-a', {
            method: 'PATCH',
            headers: {
                Authorization: `Bearer ${subAKeySecret}`,
                'If-Match': `"${initialHash}"`,
            },
            body: { content: bigYaml },
        });
        expect(bigPatch.status).to.equal(200);
        expect(bigPatch.json.data.nodeCount).to.equal(1000);
        expect(bigPatch.json.data.process).to.have.length(1);

        // Over 8MB returns 413
        const oversizedRes = await httpRequest(baseUrl, '/api/sub/sub-a', {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${subAKeySecret}` },
            body: { content: 'a'.repeat(8.5 * 1024 * 1024) },
        });
        expect(oversizedRes.status).to.equal(413);
        expect(oversizedRes.json.error.code).to.equal('PAYLOAD_TOO_LARGE');

        // Restore compact YAML
        await httpRequest(baseUrl, '/api/sub/sub-a', {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${subAKeySecret}` },
            body: { content: initialSubAYaml },
        });
    });

    it('5. keeps last 3 snapshots, supports console rollback, blocks API key snapshots, and enforces If-Match 409', async function () {
        const v1 = makeClashYaml([
            { name: 'V1', type: 'ss', server: '1.1.1.1', port: 443, cipher: 'aes-128-gcm', password: 'p1' },
        ]);
        const v2 = makeClashYaml([
            { name: 'V2', type: 'ss', server: '2.2.2.2', port: 443, cipher: 'aes-128-gcm', password: 'p2' },
        ]);
        const v3 = makeClashYaml([
            { name: 'V3', type: 'ss', server: '3.3.3.3', port: 443, cipher: 'aes-128-gcm', password: 'p3' },
        ]);
        const v4 = makeClashYaml([
            { name: 'V4', type: 'ss', server: '4.4.4.4', port: 443, cipher: 'aes-128-gcm', password: 'p4' },
        ]);

        const conflictPatch = await httpRequest(baseUrl, '/api/sub/sub-a', {
            method: 'PATCH',
            headers: {
                Authorization: `Bearer ${subAKeySecret}`,
                'If-Match': '"deadbeef"',
            },
            body: { content: v1 },
        });
        expect(conflictPatch.status).to.equal(409);

        for (const nextYaml of [v1, v2, v3, v4]) {
            const r = await httpRequest(baseUrl, '/api/sub/sub-a', {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${subAKeySecret}` },
                body: { content: nextYaml },
            });
            expect(r.status).to.equal(200);
        }

        const keySnapAttempt = await httpRequest(
            baseUrl,
            '/auth/api/sub-snapshots/sub-a',
            { headers: { Authorization: `Bearer ${subAKeySecret}` } },
        );
        expect(keySnapAttempt.status).to.equal(403);

        const snapList = await httpRequest(
            baseUrl,
            '/auth/api/sub-snapshots/sub-a',
            { cookie: aliceCookie },
        );
        expect(snapList.status).to.equal(200);
        expect(snapList.json.data.snapshots).to.have.length(3);
        expect(snapList.json.data.snapshots[0].contentHash).to.equal(sha256Hex(v3));

        const targetSnapId = snapList.json.data.snapshots[1].id;
        const rbRes = await httpRequest(
            baseUrl,
            '/auth/api/sub-snapshots/sub-a/rollback',
            {
                method: 'POST',
                cookie: aliceCookie,
                body: { snapshotId: targetSnapId },
            },
        );
        expect(rbRes.status).to.equal(200);
        expect(rbRes.json.data.contentHash).to.equal(sha256Hex(v2));

        await httpRequest(baseUrl, '/api/sub/sub-a', {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${subAKeySecret}` },
            body: { content: initialSubAYaml },
        });
    });

    it('6. handles incremental nodes: 409 on remote, 400 on batch dup, 409 on existing dup, POST delete == DELETE', async function () {
        // Remote sub incremental endpoints ALL return 409
        for (const [method, endpoint, body] of [
            [
                'POST',
                '/api/sub/remote-sub/nodes',
                {
                    mode: 'upsert',
                    nodes: [
                        'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@r.example.com:8388#R1',
                    ],
                },
            ],
            ['DELETE', '/api/sub/remote-sub/nodes', { names: ['R1'] }],
            ['POST', '/api/sub/remote-sub/nodes/delete', { names: ['R1'] }],
        ]) {
            const res = await httpRequest(baseUrl, endpoint, {
                method,
                headers: { Authorization: `Bearer ${remoteKeySecret}` },
                body,
            });
            expect(res.status, `${method} ${endpoint}`).to.equal(409);
            expect(res.json.error.code).to.equal('REMOTE_SUB_NOT_SUPPORTED');
        }

        const current = await httpRequest(baseUrl, '/api/sub/sub-a', {
            headers: { Authorization: `Bearer ${subAKeySecret}` },
        });
        const curHash = current.json.data.contentHash;

        // Duplicate names inside ONE batch -> 400
        const batchDupRes = await httpRequest(
            baseUrl,
            '/api/sub/sub-a/nodes',
            {
                method: 'POST',
                headers: { Authorization: `Bearer ${subAKeySecret}` },
                body: {
                    mode: 'upsert',
                    nodes: [
                        'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@d1.example.com:8388#SameName',
                        'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@d2.example.com:8388#SameName',
                    ],
                },
            },
        );
        expect(batchDupRes.status).to.equal(400);
        expect(batchDupRes.json.error.code).to.equal('DUPLICATE_NODE_IN_BATCH');
        expect(batchDupRes.json.error.details.duplicates).to.deep.equal([
            'SameName',
        ]);

        // Existing duplicate names in sub-dup -> 409 listing duplicate name(s)
        const dupUpsertRes = await httpRequest(
            baseUrl,
            '/api/sub/sub-dup/nodes',
            {
                method: 'POST',
                cookie: aliceCookie,
                body: {
                    mode: 'upsert',
                    nodes: [
                        'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@d3.example.com:8388#DupNode',
                    ],
                },
            },
        );
        expect(dupUpsertRes.status).to.equal(409);
        expect(dupUpsertRes.json.error.code).to.equal('EXISTING_DUPLICATE_NODES');
        expect(dupUpsertRes.json.error.details.duplicates).to.deep.equal([
            'DupNode',
        ]);

        const dupDelRes = await httpRequest(
            baseUrl,
            '/api/sub/sub-dup/nodes/delete',
            {
                method: 'POST',
                cookie: aliceCookie,
                body: { names: ['DupNode'] },
            },
        );
        expect(dupDelRes.status).to.equal(409);
        expect(dupDelRes.json.error.code).to.equal('EXISTING_DUPLICATE_NODES');
        expect(dupDelRes.json.error.details.duplicates).to.deep.equal([
            'DupNode',
        ]);

        // Batch with 1 bad node rejects atomically
        const badBatch = await httpRequest(baseUrl, '/api/sub/sub-a/nodes', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${subAKeySecret}`,
                'If-Match': `"${curHash}"`,
            },
            body: {
                mode: 'upsert',
                nodes: [
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@good.example.com:8388#GoodOne',
                    'proxies:\n  - {name: MissingPort, type: ss, server: bad.example.com}',
                ],
            },
        });
        expect(badBatch.status).to.equal(400);

        // upsert & append-only
        const upsertRes = await httpRequest(baseUrl, '/api/sub/sub-a/nodes', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${subAKeySecret}`,
                'If-Match': `"${curHash}"`,
            },
            body: {
                mode: 'upsert',
                nodes: [
                    'proxies:\n  - {name: NodeA1, type: ss, server: updated.example.com, port: 9999, cipher: aes-128-gcm, password: newpwd}',
                ],
            },
        });
        expect(upsertRes.status).to.equal(200);
        expect(upsertRes.json.data.updated).to.deep.equal(['NodeA1']);
        expect(upsertRes.json.data.nodeCount).to.equal(2);

        const appendRes = await httpRequest(baseUrl, '/api/sub/sub-a/nodes', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${subAKeySecret}`,
                'If-Match': `"${upsertRes.json.data.contentHash}"`,
            },
            body: {
                mode: 'append-only',
                nodes: [
                    'proxies:\n  - {name: NodeA1, type: ss, server: skip.example.com, port: 1111, cipher: aes-128-gcm, password: skip}',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@a3.example.com:8390#NodeA3',
                    'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@a4.example.com:8391#NodeA4',
                ],
            },
        });
        expect(appendRes.status).to.equal(200);
        expect(appendRes.json.data.skipped).to.deep.equal(['NodeA1']);
        expect(appendRes.json.data.added).to.deep.equal(['NodeA3', 'NodeA4']);
        expect(appendRes.json.data.nodeCount).to.equal(4);

        // DELETE /nodes and POST /nodes/delete produce identical reconciliation
        const delMethodRes = await httpRequest(
            baseUrl,
            '/api/sub/sub-a/nodes',
            {
                method: 'DELETE',
                headers: {
                    Authorization: `Bearer ${subAKeySecret}`,
                    'If-Match': `"${appendRes.json.data.contentHash}"`,
                },
                body: { names: ['NodeA3', 'GhostNode'] },
            },
        );
        expect(delMethodRes.status).to.equal(200);
        expect(delMethodRes.json.data.removed).to.deep.equal(['NodeA3']);
        expect(delMethodRes.json.data.notFound).to.deep.equal(['GhostNode']);
        expect(delMethodRes.json.data.nodeCount).to.equal(3);

        const postDeleteRes = await httpRequest(
            baseUrl,
            '/api/sub/sub-a/nodes/delete',
            {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${subAKeySecret}`,
                    'If-Match': `"${delMethodRes.json.data.contentHash}"`,
                },
                body: { names: ['NodeA4', 'GhostNode'] },
            },
        );
        expect(postDeleteRes.status).to.equal(200);
        expect(postDeleteRes.json.data.removed).to.deep.equal(['NodeA4']);
        expect(postDeleteRes.json.data.notFound).to.deep.equal(['GhostNode']);
        expect(postDeleteRes.json.data.nodeCount).to.equal(2);
    });

    it('7. enforces split read/write rate limits, optional IP allowlist, and redacted audit log', async function () {
        const splitCreate = await httpRequest(baseUrl, '/auth/api/keys', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'split-rl',
                writeRateLimitPerHour: 2,
                readRateLimitPerHour: 5,
                permissions: {
                    subs: {
                        mode: 'selected',
                        names: ['sub-a'],
                        actions: ['read', 'write'],
                    },
                    links: { mode: 'none', ids: [], actions: [] },
                },
            },
        });
        expect(splitCreate.status).to.equal(201);
        const rlSecret = splitCreate.json.data.secret;
        const rlKeyId = splitCreate.json.data.id;

        // Exhaust write budget (2/hr)
        for (let i = 0; i < 2; i++) {
            const wOk = await httpRequest(baseUrl, '/api/sub/sub-a', {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${rlSecret}` },
                body: { content: initialSubAYaml },
            });
            expect(wOk.status).to.equal(200);
            expect(wOk.headers.get('x-ratelimit-scope')).to.equal('write');
            expect(wOk.headers.get('x-ratelimit-limit')).to.equal('2');
        }
        const wLimited = await httpRequest(baseUrl, '/api/sub/sub-a', {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${rlSecret}` },
            body: { content: initialSubAYaml },
        });
        expect(wLimited.status).to.equal(429);
        expect(wLimited.headers.get('x-ratelimit-scope')).to.equal('write');
        expect(wLimited.headers.get('retry-after')).to.be.a('string');

        // Read/download bucket is STILL open (5/hr)!
        for (let i = 0; i < 5; i++) {
            const rPath = i % 2 === 0 ? '/api/sub/sub-a' : '/download/sub-a?target=JSON';
            const rOk = await httpRequest(baseUrl, rPath, {
                headers: { Authorization: `Bearer ${rlSecret}` },
            });
            expect(rOk.status, rPath).to.equal(200);
            expect(rOk.headers.get('x-ratelimit-scope')).to.equal('read');
            expect(rOk.headers.get('x-ratelimit-limit')).to.equal('5');
        }
        const rLimited = await httpRequest(baseUrl, '/download/sub-a?target=JSON', {
            headers: { Authorization: `Bearer ${rlSecret}` },
        });
        expect(rLimited.status).to.equal(429);
        expect(rLimited.headers.get('x-ratelimit-scope')).to.equal('read');
        expect(rLimited.headers.get('retry-after')).to.be.a('string');

        // IP allowlist
        const ipCreate = await httpRequest(baseUrl, '/auth/api/keys', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'ip-test',
                allowedIps: ['198.51.100.0/24'],
                permissions: {
                    subs: {
                        mode: 'selected',
                        names: ['sub-a'],
                        actions: ['read'],
                    },
                    links: { mode: 'none', ids: [], actions: [] },
                },
            },
        });
        const ipSecret = ipCreate.json.data.secret;
        const ipKeyId = ipCreate.json.data.id;
        expect(
            (
                await httpRequest(baseUrl, '/api/sub/sub-a', {
                    headers: { Authorization: `Bearer ${ipSecret}` },
                })
            ).status,
        ).to.equal(403);
        await httpRequest(baseUrl, `/auth/api/keys/${ipKeyId}`, {
            method: 'PATCH',
            cookie: aliceCookie,
            body: { allowedIps: ['127.0.0.1/32'] },
        });
        expect(
            (
                await httpRequest(baseUrl, '/api/sub/sub-a', {
                    headers: { Authorization: `Bearer ${ipSecret}` },
                })
            ).status,
        ).to.equal(200);

        // Audit file never contains plaintext keys, content, or remote tokens
        const auditRes = await httpRequest(
            baseUrl,
            '/auth/api/keys/audit?limit=150',
            { cookie: aliceCookie },
        );
        expect(auditRes.status).to.equal(200);
        const statuses = new Set(auditRes.json.data.map((e) => e.statusCode));
        expect(statuses.has(200)).to.equal(true);
        expect(statuses.has(400)).to.equal(true);
        expect(statuses.has(403)).to.equal(true);
        expect(statuses.has(409)).to.equal(true);
        expect(statuses.has(429)).to.equal(true);

        const auditFilePath = path.join(
            dataDir,
            'users',
            aliceUser.id,
            'api-key-audit.json',
        );
        const rawAuditText = fs.readFileSync(auditFilePath, 'utf-8');
        expect(rawAuditText).to.not.include(subAKeySecret);
        expect(rawAuditText).to.not.include(remoteKeySecret);
        expect(rawAuditText).to.not.include('super-secret-token');
        expect(rawAuditText).to.not.include('new-secret-token');
        expect(rawAuditText).to.not.include('updated.example.com');
        expect(rawAuditText).to.not.include('p'.repeat(50));

        await httpRequest(baseUrl, `/auth/api/keys/${rlKeyId}`, {
            method: 'DELETE',
            cookie: aliceCookie,
        });
        await httpRequest(baseUrl, `/auth/api/keys/${ipKeyId}`, {
            method: 'DELETE',
            cookie: aliceCookie,
        });
    });

    it('8. non-regression: anti-escalation 403, invalid key 401, cross-user isolation, lifecycle', async function () {
        const lkCreate = await httpRequest(baseUrl, '/auth/api/keys', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'link-a-only',
                permissions: {
                    subs: { mode: 'none', names: [], actions: [] },
                    links: {
                        mode: 'selected',
                        ids: [aliceLinkA.id],
                        actions: ['read', 'write'],
                    },
                },
            },
        });
        linkAKeyId = lkCreate.json.data.id;
        linkAKeySecret = lkCreate.json.data.secret;
        expect(
            (
                await httpRequest(baseUrl, `/auth/api/links/${aliceLinkB.id}`, {
                    method: 'PATCH',
                    headers: { Authorization: `Bearer ${linkAKeySecret}` },
                    body: { target: 'Surge' },
                })
            ).status,
        ).to.equal(403);

        const fullCreate = await httpRequest(baseUrl, '/auth/api/keys', {
            method: 'POST',
            cookie: aliceCookie,
            body: {
                name: 'full-scope',
                permissions: {
                    subs: {
                        mode: 'all',
                        names: [],
                        actions: ['read', 'write', 'create', 'delete'],
                    },
                    links: {
                        mode: 'all',
                        ids: [],
                        actions: ['read', 'write', 'create', 'delete'],
                    },
                },
            },
        });
        fullKeyId = fullCreate.json.data.id;
        fullKeySecret = fullCreate.json.data.secret;

        // Invalid key + valid cookie MUST return 401
        expect(
            (
                await httpRequest(baseUrl, '/api/subs', {
                    cookie: aliceCookie,
                    headers: { Authorization: 'Bearer ssak_invalid_token_value' },
                })
            ).status,
        ).to.equal(401);

        // Snapshots, rollback, audit, keys CRUD, me, notify, admin, settings, collections, tokens, /u/:subKey/api/* -> 403
        for (const [method, endpoint] of [
            ['GET', '/auth/api/keys'],
            ['GET', '/auth/api/keys/audit'],
            ['GET', '/auth/api/me'],
            ['POST', '/auth/api/me/password'],
            ['GET', '/auth/api/notify'],
            ['GET', '/auth/api/admin/users'],
            ['GET', '/auth/api/sub-snapshots/sub-a'],
            ['POST', '/auth/api/sub-snapshots/sub-a/rollback'],
            ['GET', '/api/settings'],
            ['GET', '/api/collections'],
            ['GET', '/api/tokens'],
            ['GET', `/u/${aliceUser.subKey}/api/subs`],
        ]) {
            const res = await httpRequest(baseUrl, endpoint, {
                method,
                headers: { Authorization: `Bearer ${fullKeySecret}` },
            });
            expect(res.status, `${method} ${endpoint}`).to.equal(403);
        }

        // Cross-user isolation
        expect(
            (
                await httpRequest(baseUrl, '/api/sub/bob-sub', {
                    headers: { Authorization: `Bearer ${fullKeySecret}` },
                })
            ).status,
        ).to.equal(404);
        expect(
            (
                await httpRequest(baseUrl, `/auth/api/keys/${linkAKeyId}`, {
                    method: 'DELETE',
                    cookie: bobCookie,
                })
            ).status,
        ).to.equal(404);

        // URI-line local sub incremental upsert works
        const uriUpsert = await httpRequest(
            baseUrl,
            '/api/sub/sub-uri/nodes',
            {
                method: 'POST',
                headers: { Authorization: `Bearer ${fullKeySecret}` },
                body: {
                    mode: 'upsert',
                    nodes: [
                        'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@u2.example.com:8388#UriNode2',
                    ],
                },
            },
        );
        expect(uriUpsert.status).to.equal(200);
        expect(uriUpsert.json.data.added).to.deep.equal(['UriNode2']);

        // Rotate invalidates old secret
        const rot = await httpRequest(baseUrl, `/auth/api/keys/${subAKeyId}`, {
            method: 'PATCH',
            cookie: aliceCookie,
            body: { rotateKey: true },
        });
        expect(
            (
                await httpRequest(baseUrl, '/api/sub/sub-a', {
                    headers: { Authorization: `Bearer ${subAKeySecret}` },
                })
            ).status,
        ).to.equal(401);
        expect(
            (
                await httpRequest(baseUrl, '/api/sub/sub-a', {
                    headers: { Authorization: `Bearer ${rot.json.data.secret}` },
                })
            ).status,
        ).to.equal(200);

        await httpRequest(baseUrl, `/auth/api/keys/${fullKeyId}`, {
            method: 'DELETE',
            cookie: aliceCookie,
        });
        expect(
            (
                await httpRequest(baseUrl, '/api/sub/sub-a', {
                    headers: { Authorization: `Bearer ${fullKeySecret}` },
                })
            ).status,
        ).to.equal(401);
    });
});
