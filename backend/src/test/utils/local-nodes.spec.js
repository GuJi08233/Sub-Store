import { expect } from 'chai';
import { describe, it } from 'mocha';
import { Base64 } from 'js-base64';
import {
    parseLocalNodeEntries,
    renameLocalNodeRaw,
} from '@/utils/local-nodes';
import { ProxyUtils } from '@/core/proxy-utils';

function makeVmessUri(obj) {
    return `vmess://${Base64.encode(JSON.stringify(obj))}`;
}

describe('local-nodes utility', function () {
    const sampleVmess = makeVmessUri({
        v: '2',
        ps: 'PopVPN 美国 01',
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
    });

    const sampleVless =
        'vless://11111111-2222-3333-4444-555555555555@jp.example.com:443?encryption=none&security=tls&type=ws&host=jp.example.com&path=%2Fvless#%E6%97%A5%E6%9C%AC%2001';

    const sampleSs =
        'ss://YWVzLTEyOC1nY206cGFzc3dvcmQ=@hk.example.com:8388#%E9%A6%99%E6%B8%AF%20SS';

    const sampleClashJson = JSON.stringify({
        name: '新加坡 Mihomo',
        type: 'trojan',
        server: 'sg.example.com',
        port: 443,
        password: 'secret',
        sni: 'sg.example.com',
    });

    it('parses mixed URI lines and keeps invalid lines separated', function () {
        const content = [
            sampleVmess,
            '',
            '# a plain comment line',
            sampleVless,
            sampleSs,
        ].join('\n');

        const parsed = parseLocalNodeEntries(content);
        expect(parsed.preprocessed).to.equal(false);
        expect(parsed.items).to.have.lengthOf(3);
        expect(parsed.invalidLines).to.have.lengthOf(1);
        expect(parsed.invalidLines[0].raw).to.equal('# a plain comment line');

        expect(parsed.items[0].name).to.equal('PopVPN 美国 01');
        expect(parsed.items[0].type).to.equal('vmess');
        expect(parsed.items[0].server).to.equal('185.204.1.10');
        expect(parsed.items[0].port).to.equal(443);
        expect(parsed.items[0].network).to.equal('ws');
        expect(parsed.items[0].tls).to.equal(true);
        expect(parsed.items[0].raw).to.equal(sampleVmess);

        expect(parsed.items[1].name).to.equal('日本 01');
        expect(parsed.items[1].type).to.equal('vless');
        expect(parsed.items[2].name).to.equal('香港 SS');
        expect(parsed.items[2].type).to.equal('ss');
    });

    it('expands Base64-encoded subscription blocks into individual node items', function () {
        const b64 = Base64.encode([sampleVmess, sampleVless].join('\n'));
        const parsed = parseLocalNodeEntries(b64);

        expect(parsed.preprocessed).to.equal(true);
        expect(parsed.invalidLines).to.have.lengthOf(0);
        expect(parsed.items).to.have.lengthOf(2);
        expect(parsed.items[0].name).to.equal('PopVPN 美国 01');
        expect(parsed.items[0].raw).to.equal(sampleVmess);
        expect(parsed.items[1].name).to.equal('日本 01');
        expect(parsed.items[1].raw).to.equal(sampleVless);
    });

    it('expands Clash YAML proxies blocks into single-line JSON entries', function () {
        const yamlText = [
            'proxies:',
            '  - name: 英国节点',
            '    type: trojan',
            '    server: uk.example.com',
            '    port: 443',
            '    password: pwd',
            '    sni: uk.example.com',
            '  - name: 德国节点',
            '    type: ss',
            '    server: de.example.com',
            '    port: 8388',
            '    cipher: aes-128-gcm',
            '    password: pass',
        ].join('\n');

        const parsed = parseLocalNodeEntries(yamlText);
        expect(parsed.preprocessed).to.equal(true);
        expect(parsed.invalidLines).to.have.lengthOf(0);
        expect(parsed.items).to.have.lengthOf(2);
        expect(parsed.items[0].name).to.equal('英国节点');
        expect(parsed.items[0].type).to.equal('trojan');
        expect(parsed.items[1].name).to.equal('德国节点');
        expect(parsed.items[1].type).to.equal('ss');

        // Re-joining extracted lines with a URI line remains parseable by ProxyUtils.parse
        const combined = [parsed.items[0].raw, sampleVless].join('\n');
        const reparsed = ProxyUtils.parse(combined);
        expect(reparsed).to.have.lengthOf(2);
        expect(reparsed[0].name).to.equal('英国节点');
        expect(reparsed[1].name).to.equal('日本 01');
    });

    it('renames VMess URI losslessly while preserving transport and TLS options', function () {
        const { item } = renameLocalNodeRaw(sampleVmess, '洛杉矶 专线 01');
        expect(item.name).to.equal('洛杉矶 专线 01');
        expect(item.type).to.equal('vmess');
        expect(item.server).to.equal('185.204.1.10');
        expect(item.port).to.equal(443);
        expect(item.network).to.equal('ws');
        expect(item.tls).to.equal(true);

        const reparsed = ProxyUtils.parse(item.raw);
        expect(reparsed).to.have.lengthOf(1);
        expect(reparsed[0].name).to.equal('洛杉矶 专线 01');
        expect(reparsed[0].uuid).to.equal(
            '11111111-2222-3333-4444-555555555555',
        );
        expect(reparsed[0]['ws-opts']?.path).to.equal('/ws');
        expect(reparsed[0]['ws-opts']?.headers?.Host).to.equal(
            'cdn.example.com',
        );
    });

    it('renames VLESS, SS, Clash JSON, Surge and QX lines losslessly', function () {
        const vlessRes = renameLocalNodeRaw(sampleVless, '东京 高速');
        expect(vlessRes.item.name).to.equal('东京 高速');
        expect(vlessRes.item.server).to.equal('jp.example.com');

        const ssRes = renameLocalNodeRaw(sampleSs, '香港 备用');
        expect(ssRes.item.name).to.equal('香港 备用');
        expect(ssRes.item.server).to.equal('hk.example.com');

        const clashRes = renameLocalNodeRaw(sampleClashJson, '狮城 Trojan');
        expect(clashRes.item.name).to.equal('狮城 Trojan');
        expect(clashRes.item.server).to.equal('sg.example.com');

        const surgeLine =
            'OldSurge = ss, 1.2.3.4, 8388, encrypt-method=aes-128-gcm, password=pass';
        const surgeRes = renameLocalNodeRaw(surgeLine, 'NewSurge');
        expect(surgeRes.item.name).to.equal('NewSurge');
        expect(surgeRes.item.server).to.equal('1.2.3.4');

        const qxLine =
            'shadowsocks=1.2.3.4:8388, method=aes-128-gcm, password=pass, tag=OldQX';
        const qxRes = renameLocalNodeRaw(qxLine, 'NewQX');
        expect(qxRes.item.name).to.equal('NewQX');
        expect(qxRes.item.server).to.equal('1.2.3.4');
    });

    it('rejects empty names or unparseable raw lines', function () {
        expect(() => renameLocalNodeRaw(sampleVless, '   ')).to.throw();
        expect(() =>
            renameLocalNodeRaw('not-a-valid-node-line', 'NewName'),
        ).to.throw();
    });
});
