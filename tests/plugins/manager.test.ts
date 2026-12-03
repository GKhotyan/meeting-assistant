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
