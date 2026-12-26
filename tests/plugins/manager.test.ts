import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginManager } from '../../src/plugin-manager/manager';
import type { Plugin, PluginContext } from '../../src/plugin-sdk';
const root = () => mkdtempSync(join(tmpdir(), 'ma-plugins-'));
const plugin = (id = 'test-plugin', extra: Partial<Plugin> = {}): Plugin => ({ manifest: { id, name: 'Test', version: '1.0.0', description: 'Test plugin', enabledByDefault: false, pluginApiVersion: 1, capabilities: [], uiContributions: [] }, ...extra });
const context = (): PluginContext => ({ meetings: { get: () => undefined }, transcripts: { get: () => undefined }, summaries: { get: () => undefined }, settings: { get: () => ({}) }, storage: { read: () => undefined, write: () => { } }, log: () => { } });
test('plugins are disabled, reject duplicates, persist enable/disable, and activate idempotently', async () => {
    let calls = 0;
    const p = plugin('test-plugin', { activate: () => { calls++; } }), r = root();
    const m = new PluginManager(r, [p], () => context());
    await m.start();
    assert.equal(m.catalog()[0].enabled, false);
    assert.throws(() => new PluginManager(r, [p, p], () => context()), /Duplicate/);
    await m.setEnabled(p.manifest.id, true);
    await m.setEnabled(p.manifest.id, true);
    assert.equal(calls, 1);
    const restored = new PluginManager(r, [p], () => context());
    await restored.start();
    assert.equal(restored.catalog()[0].status, 'active');
    await restored.setEnabled(p.manifest.id, false);
    assert.equal(restored.catalog()[0].enabled, false);
    assert.equal(JSON.parse(readFileSync(join(r, 'settings/plugins.json'), 'utf8')).version, 1);
});
test('events and hooks isolate errors and disabled plugins; hooks are bounded and deterministic', async () => {
    const seen: string[] = [];
    const m = new PluginManager(root(), [
        plugin('a-test', { onEvent: () => { seen.push('a'); throw Error('secret'); }, beforeSummaryGeneration: () => [{ source: 'a', content: 'context' }] }),
        plugin('b-test', { onEvent: () => { seen.push('b'); }, beforeSummaryGeneration: () => { throw Error(); } })
    ], () => context(), 30);
    await m.start();
    await m.dispatch({ type: 'transcript.completed', meetingId: 'm', occurredAt: new Date().toISOString() });
    assert.deepEqual(seen, []);
    await m.setEnabled('a-test', true);
    await m.setEnabled('b-test', true);
    await m.dispatch({ type: 'transcript.completed', meetingId: 'm', occurredAt: new Date().toISOString() });
    assert.deepEqual(seen, ['a', 'b']);
    assert.deepEqual((await m.beforeSummaryGeneration('m')).fragments, [{ pluginId: 'a-test', source: 'a', content: 'context' }]);
    await m.setEnabled('a-test', false);
    assert.deepEqual((await m.beforeSummaryGeneration('m')).fragments, []);
});
test('activation failures are isolated; corrupt settings and symlinks are preserved and rejected', async () => {
    const r = root();
    const m = new PluginManager(r, [plugin('bad-test', { activate: () => { throw Error('credential'); } })], () => context());
    await m.start();
    await m.setEnabled('bad-test', true);
    assert.equal(m.catalog()[0].status, 'error');
    assert.doesNotMatch(JSON.stringify(m.catalog()), /credential/);
    writeFileSync(join(r, 'settings/plugins.json'), '{bad');
    const damaged = new PluginManager(r, [plugin()], () => context());
    await damaged.start();
    assert.equal(damaged.catalog()[0].status, 'error');
    await assert.rejects(damaged.setEnabled('test-plugin', true), /plugin settings/i);
    assert.equal(readFileSync(join(r, 'settings/plugins.json'), 'utf8'), '{bad');
    const s = root();
    symlinkSync(r, join(s, 'settings'));
    const unsafe = new PluginManager(s, [plugin()], () => context());
    assert.equal(unsafe.catalog()[0].status, 'error');
    await assert.rejects(unsafe.setEnabled('test-plugin', true), /plugin settings/i);
});
test('late hook results from an earlier activation are discarded, and untrusted metadata is bounded', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => release = r);
    const p = plugin('race-test', { beforeSummaryGeneration: async () => { await gate; return [{ source: 'source', content: 'context', links: ['https://example.com/' + 'x'.repeat(1800)] }]; } });
    const m = new PluginManager(root(), [p], () => context());
    await m.start();
    await m.setEnabled('race-test', true);
    const pending = m.beforeSummaryGeneration('m');
    await new Promise(r => setImmediate(r));
    await m.setEnabled('race-test', false);
    await m.setEnabled('race-test', true);
    release();
    assert.deepEqual((await pending).fragments, []);
});
test('close waits for in-flight activation and deactivation and refuses later toggles', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => release = r);
    let entered!: () => void;
    const activation = new Promise<void>(r => entered = r);
    const steps: string[] = [];
    const p = plugin('close-test', { activate: async () => { entered(); await gate; steps.push('activated'); }, deactivate: async () => { await new Promise(r => setImmediate(r)); steps.push('deactivated'); } });
    const m = new PluginManager(root(), [p], () => context());
    await m.start();
    const enabling = m.setEnabled('close-test', true);
    await activation;
    const closing = m.close();
    release();
    await enabling;
    await closing;
    assert.deepEqual(steps, ['activated', 'deactivated']);
    assert.notEqual(m.get('close-test').status, 'active');
    await assert.rejects(m.setEnabled('close-test', true), /shutting down/);
});
test('hook timeouts and omitted material produce safe explicit warnings', async () => {
    const m = new PluginManager(root(), [plugin('oversize-test', { beforeSummaryGeneration: () => [{ source: 'notes', content: 'x'.repeat(9000) }] }), plugin('timeout-test', { beforeSummaryGeneration: () => new Promise(() => { }) })], () => context(), 20);
    await m.start();
    await m.setEnabled('oversize-test', true);
    await m.setEnabled('timeout-test', true);
    const result = await m.beforeSummaryGeneration('m');
    assert.deepEqual(result.fragments, []);
    assert.equal(result.warnings.length, 2);
});
test('a settings request waiting for its body cannot run under a later activation', async () => {
    let calls = 0;
    let release!: (value: unknown) => void;
    const body = new Promise<unknown>(resolve => { release = resolve; });
    const m = new PluginManager(root(), [plugin('settings-test', { routes: [{
        scope: 'settings', path: 'check', method: 'POST', handle: () => { calls++; },
    }] })], () => context());
    await m.start();
    await m.setEnabled('settings-test', true);
    const pending = m.route('settings-test', 'check', '', 'POST', () => body);
    await m.setEnabled('settings-test', false);
    await m.setEnabled('settings-test', true);
    release({});
    await assert.rejects(pending, /Plugin is disabled/);
    assert.equal(calls, 0);
});

test('project tabs and routes validate slugs, titles, scope, methods and per-plugin uniqueness', async () => {
    const tab = { type: 'project-tab', id: 'report', title: 'Report' } as const;
    const route = { scope: 'project', path: 'report', method: 'GET', handle: () => 'ok' } as const;
    const make = (tabs: unknown[], routes: unknown[]) => new PluginManager(root(), [plugin('reports', {
        manifest: { ...plugin('reports').manifest, uiContributions: tabs as Plugin['manifest']['uiContributions'] },
        routes: routes as Plugin['routes'],
    })], context);
    const manager = make([tab], [route, { ...route, method: 'PUT' }]);
    assert.deepEqual(manager.get('reports').uiContributions, []);
    await manager.setEnabled('reports', true);
    assert.deepEqual(manager.get('reports').uiContributions, [tab]);
    assert.equal(manager.routeMetadata('reports', 'report').scope, 'project');
    for (const invalid of [
        { type: 'project' }, { id: 'bad--slug' }, { id: '../x' }, { id: undefined }, { id: 'a'.repeat(81) },
        { title: ' ' }, { title: 1 }, { title: 'x'.repeat(121) }, { requiresRecordingFile: 'screenshot' },
        { requiresMeetingData: true }, { showWhenUnavailable: true }, { automationStep: 'x' }, { url: '/other.js' },
    ]) assert.throws(() => make([{ ...tab, ...invalid }], []), /Invalid UI contribution/);
    assert.throws(() => make([tab, tab], []), /Invalid UI contribution/);
    for (const invalid of [
        { scope: 'projects' }, { scope: null }, { path: 'bad--slug' }, { path: 'a'.repeat(81) }, { path: 'enabled' },
        { method: 'DELETE' }, { method: undefined }, { method: 'POST', acceptsInput: true },
        { queryKeys: ['projectId'] }, { queryKeys: ['meetingId'] }, { queryKeys: ['a', 'a'] },
        { queryKeys: ['__proto__'] }, { method: 'PUT', queryKeys: ['page'] },
        { timeoutMs: 30001 }, { timeoutMs: 0 }, { handle: null },
    ]) assert.throws(() => make([], [{ ...route, ...invalid }]), /Invalid plugin route/);
    assert.throws(() => make([], [route, route]), /Invalid plugin route/);
    assert.throws(() => make([], [route, { ...route, scope: 'meeting', method: 'POST' }]), /Invalid plugin route/);
});

test('project dispatch rejects the wrong scope and discards a body or result from a previous activation', async () => {
    const signals: AbortSignal[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const p = plugin('reports', { routes: [
        { scope: 'settings', path: 'config', method: 'GET', handle: () => 'settings' },
        { path: 'session', handle: () => 'meeting' },
        { scope: 'project', path: 'report', method: 'POST', async handle(_, id, signal) {
            signals.push(signal);
            if (signals.length === 1) await gate;
            return id;
        } },
    ] });
    const m = new PluginManager(root(), [p], () => ({
        ...context(), meetings: { get: () => assert.fail('Unexpected meeting lookup') },
    }), 3000, () => assert.fail('Unexpected write check'));
    await m.setEnabled('reports', true);
    await assert.rejects(m.route('reports', 'report', 'demo', 'POST'), { status: 404 });
    await assert.rejects(m.route('reports', 'report', '', 'POST'), { status: 404 });
    for (const path of ['session', 'config'])
        await assert.rejects(m.routeProject('reports', path, 'demo'), { status: 404 });
    const waiting = assert.rejects(m.routeProject('reports', 'report', 'demo', 'POST', () => gate), { status: 409 });
    const running = assert.rejects(m.routeProject('reports', 'report', 'demo', 'POST'), { status: 409 });
    await new Promise(resolve => setImmediate(resolve));
    await m.setEnabled('reports', false);
    assert.equal(signals[0].aborted, true);
    await m.setEnabled('reports', true);
    assert.equal(await m.routeProject('reports', 'report', 'other', 'POST'), 'other');
    release();
    await Promise.all([waiting, running]);
    assert.equal(signals.length, 2);
    assert.equal(signals[1].aborted, true);
});

test('project deadlines and caller cancellation abort handlers and suppress unsafe errors', async () => {
    let signal!: AbortSignal;
    const m = new PluginManager(root(), [plugin('reports', { routes: [
        { scope: 'project', path: 'slow', method: 'GET', timeoutMs: 25, handle(_, _id, s) {
            signal = s;
            return new Promise(() => {});
        } },
        { scope: 'project', path: 'failure', method: 'GET', handle() { throw Error('secret'); } },
    ] })], context);
    await m.setEnabled('reports', true);
    for (const path of ['slow', 'failure'])
        await assert.rejects(m.routeProject('reports', path, 'demo'), { status: 502, message: 'Plugin request failed' });
    assert.equal(signal.aborted, true);
    const controller = new AbortController();
    const pending = m.routeProject('reports', 'slow', 'demo', 'GET', undefined, controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(signal.aborted, false);
    controller.abort();
    await assert.rejects(pending, { status: 409 });
    assert.equal(signal.aborted, true);
});
