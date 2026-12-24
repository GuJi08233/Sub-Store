import { expect } from 'chai';
import { describe, it } from 'mocha';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { parseLocalNodeEntries } from '@/utils/local-nodes';

const script = new vm.Script(
    fs.readFileSync(
        path.resolve(__dirname, '../../../../frontend/app.js'),
        'utf8',
    ),
    { filename: 'frontend/app.js' },
);
const original = 'trojan://demo@a.example:443#A';
const replacement = 'trojan://demo@b.example:443#B';
const yaml = [
    'proxies:',
    '  - {type: http, name: A, server: a.example, port: 80}',
    'rules:',
    '  - MATCH,DIRECT',
].join('\n');
const tick = () => new Promise((resolve) => setImmediate(resolve));

// 直接运行控制台脚本，用表单、点击事件和实际提交的 PATCH 验证行为。
async function openConsole({
    sub = {},
    link = {},
    loadNodes,
    confirm = () => true,
} = {}) {
    const pool = { name: 'pool', source: 'local', content: original, ...sub };
    const links = ['one', 'two'].map((id) => ({
        id,
        name: id,
        sourceType: 'all',
        selectionMode: 'selected',
        ...link,
    }));
    const writes = [];
    const events = {};
    const elements = new Map();
    function element(id) {
        if (id.startsWith('localNode') && id !== 'localNodeEditorRoot')
            return null;
        if (!elements.has(id))
            elements.set(id, {
                addEventListener() {},
                appendChild() {},
                querySelectorAll() {
                    return [];
                },
                classList: { add() {}, remove() {}, toggle() {} },
            });
        return elements.get(id);
    }
    const ui = {
        writes,
        parse: parseLocalNodeEntries,
        saveLink: async () => {},
        input(id, value) {
            events.input({ target: { id, value } });
        },
        async click(action, data = {}) {
            const button = { dataset: { action, ...data } };
            await events.click({
                target: {
                    closest: (selector) =>
                        selector === '[data-action]' ? button : null,
                },
            });
            await tick();
        },
        async submit() {
            const fields = {
                origName: pool.name,
                displayName: '新名称',
                source: pool.source,
                url: pool.url,
            };
            await events.submit({
                preventDefault() {},
                target: { id: 'subForm', fields },
            });
        },
        get editor() {
            return element('localNodeEditorRoot').innerHTML;
        },
        get firstNode() {
            return this.editor.match(/data-node-id="([^"]+)"/)[1];
        },
        get dirty() {
            let dirty = false;
            events.beforeunload({
                preventDefault() {
                    dirty = true;
                },
            });
            return dirty;
        },
    };
    async function request(url, { method, body }) {
        if (method === 'PATCH') {
            const patch = JSON.parse(body);
            writes.push({ url, patch });
            if (url === '/api/sub/pool') return { ...pool, ...patch };
            const target = links.find((l) => url === '/auth/api/links/' + l.id);
            await ui.saveLink();
            return { ...target, ...patch };
        }
        if (url === '/auth/api/me' || url.startsWith('/api/sub/flow/'))
            return {};
        if (url === '/api/subs') return [pool];
        if (url === '/auth/api/links') return links;
        if (url === '/auth/api/local-nodes/parse')
            return ui.parse(JSON.parse(body).content);
        if (url.startsWith('/auth/api/nodes')) {
            if (loadNodes) return loadNodes();
            const nodes = ['A', 'B'].map((name) => ({
                name,
                key: 'pool::' + name,
            }));
            return { subscriptions: [{ name: 'pool', status: 'ok', nodes }] };
        }
        throw new Error('Unexpected request ' + url);
    }
    const listen = (name, fn) => {
        events[name] = fn;
    };
    script.runInNewContext({
        document: {
            documentElement: { removeAttribute() {} },
            getElementById: element,
            createElement: () => ({}),
            addEventListener: listen,
        },
        window: { addEventListener: listen, confirm },
        localStorage: { getItem() {}, setItem() {} },
        location: { origin: 'https://example.invalid' },
        setTimeout() {},
        FormData: class {
            constructor(form) {
                this.fields = form.fields;
            }
            get(name) {
                return this.fields[name] ?? null;
            }
        },
        async fetch(url, opts) {
            const data = await request(url, opts);
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ data }),
            };
        },
    });
    await tick();
    return ui;
}

describe('subscription console', function () {
    for (const source of ['local', 'remote']) {
        it(
            'preserves the hidden source when editing a mixed ' +
                source +
                ' subscription',
            async function () {
                const sub = {
                    source,
                    mergeSources:
                        source === 'local' ? 'localFirst' : 'remoteFirst',
                    url: 'https://example.invalid/sub',
                };
                const ui = await openConsole({ sub });
                await ui.click('open-edit-sub', { subName: 'pool' });
                await ui.submit();
                const { patch } = ui.writes[0];
                expect(patch.displayName).to.equal('新名称');
                expect(patch).not.to.have.property(
                    source === 'local' ? 'url' : 'content',
                );
            },
        );
    }

    it('preserves the complete source after a preview and a cancelled conversion', async function () {
        const ui = await openConsole({ confirm: () => false });
        await ui.click('open-edit-sub', { subName: 'pool' });
        await ui.click('local-switch-mode', { mode: 'raw' });
        ui.input('localNodeRawTextarea', yaml);
        await ui.click('local-switch-mode', { mode: 'visual' });
        await ui.click('local-delete-node', { nodeId: ui.firstNode });
        await ui.submit();
        expect(ui.writes[0].patch.content).to.equal(yaml);
    });

    it('keeps raw edits after a failed preview without submitting stale nodes', async function () {
        const ui = await openConsole();
        await ui.click('open-edit-sub', { subName: 'pool' });
        await ui.click('local-switch-mode', { mode: 'raw' });
        ui.input('localNodeRawTextarea', replacement);
        ui.parse = () => {
            throw new Error('parse failed');
        };
        await ui.click('local-switch-mode', { mode: 'visual' });
        await ui.submit();
        expect(ui.writes).to.be.empty;
        await ui.click('local-switch-mode', { mode: 'raw' });
        await ui.submit();
        expect(ui.writes[0].patch.content).to.equal(replacement);
    });

    it('keeps a partial edit open and accepts the corrected input', async function () {
        const ui = await openConsole();
        await ui.click('open-edit-sub', { subName: 'pool' });
        await ui.click('local-edit-node', { nodeId: ui.firstNode });
        ui.input('localNodeEditRaw', replacement + '\nunfinished line');
        await ui.submit();
        expect(ui.writes).to.be.empty;
        expect(ui.editor).to.include('unfinished line');
        ui.input('localNodeEditRaw', replacement);
        await ui.submit();
        expect(ui.writes[0].patch.content).to.equal(replacement);
    });

    for (const switchTab of [false, true]) {
        it(
            'keeps edits during a save ' +
                (switchTab ? 'on another link' : 'on the same link'),
            async function () {
                const ui = await openConsole();
                let finish;
                ui.saveLink = () =>
                    new Promise((resolve) => {
                        finish = resolve;
                    });
                await ui.click('toggle-node', { nodeKey: 'pool::A' });
                await ui.click('save-export-draft');
                if (switchTab)
                    await ui.click('select-export-tab', { linkId: 'two' });
                await ui.click('toggle-node', { nodeKey: 'pool::B' });
                finish();
                await tick();
                expect(ui.dirty).to.equal(true);
                ui.saveLink = async () => {};
                await ui.click('save-export-draft');
                const { url, patch } = ui.writes[1];
                expect(url).to.equal(
                    '/auth/api/links/' + (switchTab ? 'two' : 'one'),
                );
                expect(patch.selectedNodes).to.deep.equal(
                    switchTab ? ['pool::B'] : ['pool::A', 'pool::B'],
                );
                expect(ui.dirty).to.equal(false);
            },
        );
    }

    it('waits for the node pool before converting all to selected', async function () {
        let finish;
        const ui = await openConsole({
            link: { selectionMode: 'all' },
            loadNodes: () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        });
        await ui.click('set-selection-mode', { mode: 'selected' });
        expect(ui.dirty).to.equal(false);
        finish({
            subscriptions: [
                {
                    name: 'pool',
                    status: 'ok',
                    nodes: [{ key: 'pool::A', name: 'A' }],
                },
            ],
        });
        await tick();
        await ui.click('set-selection-mode', { mode: 'selected' });
        await ui.click('save-export-draft');
        expect(ui.writes[0].patch.selectedNodes).to.deep.equal(['pool::A']);
    });

    it('allows cancelling a conversion when a subscription failed to load', async function () {
        const ui = await openConsole({
            link: { selectedNodes: ['pool::A'] },
            loadNodes: () => ({
                subscriptions: [{ name: 'pool', status: 'error', nodes: [] }],
            }),
            confirm: () => false,
        });
        await ui.click('set-selection-mode', { mode: 'subs' });
        expect(ui.dirty).to.equal(false);
    });
});
