import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Controller } from '../support/controller';
import { PluginManager } from '../../src/plugin-manager/manager';
import { PluginRouteConflict, type Plugin, type ProjectPluginRoute } from '../../src/plugin-sdk';
import { createApp } from '../../src/server/app';
import { composeServices } from '../../src/server/composition';

test('project HTTP routes use the checked path, isolate scopes and respect host request checks', { timeout: 10000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'ma-project-routes-'));
    const controller = new Controller(root, () => assert.fail('Unexpected recording'));
    const project = controller.projects.create('Empty');
    let calls = 0;
    let started!: (signal: AbortSignal) => void;
    const plugin: Plugin = {
        manifest: { id: 'reports', name: 'Reports', version: '1', description: 'Fixture',
            enabledByDefault: false, pluginApiVersion: 1, capabilities: [],
            uiContributions: [{ type: 'project-tab', id: 'report', title: 'Report' }] },
        routes: [
            ...(['GET', 'POST', 'PUT'] as const).map((method): ProjectPluginRoute => ({
                scope: 'project', path: 'report', method,
                handle(_, projectId, signal, input) {
                    calls++;
                    signal.throwIfAborted();
                    return { projectId, method, input };
                },
            })),
            { scope: 'project', path: 'locked', method: 'GET', handle() { throw new PluginRouteConflict('Busy'); } },
            { scope: 'project', path: 'page', method: 'GET', queryKeys: ['cursor'], handle: (_, id, _signal, input) => ({ id, input }) },
            { scope: 'project', path: 'wait', method: 'GET', handle(_, _id, signal) {
                started(signal);
                return new Promise(resolve => signal.addEventListener('abort', () => resolve('stale'), { once: true }));
            } },
            { scope: 'settings', path: 'config', method: 'PUT', handle: (_, input) => input },
            { path: 'details', handle: (_, id) => ({ id }) },
        ],
    };
    const plugins = new PluginManager(root, [plugin], () => ({
        meetings: { get: id => id === 'demo' ? { id, meetingName: 'Demo', status: 'completed', createdAt: '2026-01-01' } : undefined },
        transcripts: { get: () => undefined }, summaries: { get: () => undefined }, settings: { get: () => ({}) },
        storage: { read: () => undefined, write: () => {} }, log: () => {},
    }));
    const services = composeServices(controller);
    const server = createApp(controller, { publicDir: 'public', password: 'fixture', services: { ...services, plugins } });
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await Promise.all([plugins.close(), services.close()]);
        rmSync(root, { recursive: true, force: true });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const auth = { Authorization: 'Basic ' + Buffer.from('assistant:fixture').toString('base64') };
    const request = (path: string, method = 'GET', input?: unknown, headers = {}) => fetch(base + path, {
        method, headers: { ...auth, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(input),
    });
    const prefix = '/api/projects/' + project.id + '/plugins/reports/';
    const path = prefix + 'report';
    const legacy = '/api/plugins/reports/';
    assert.equal((await fetch(base + path)).status, 401);
    assert.equal((await request(path)).status, 409);
    assert.equal((await request(legacy + 'report?meetingId=demo')).status, 404);
    assert.equal((await request(legacy + 'absent?meetingId=demo')).status, 409);
    await plugins.setEnabled('reports', true);
    for (const method of ['GET', 'POST', 'PUT']) {
        const input = method === 'GET' ? undefined : { number: 2 };
        const response = await request(path, method, input);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { projectId: project.id, method, ...(input && { input }) });
    }
    for (const url of [path.replace(project.id, 'missing'), path.replace('reports', 'unknown'), prefix + 'absent',
        prefix + 'details', prefix + 'config', legacy + 'report', legacy + 'report?meetingId=demo'])
        assert.equal((await request(url)).status, 404, url);
    assert.equal((await request(prefix + 'config', 'PUT', {})).status, 404);
    assert.equal((await request(path, 'DELETE')).status, 405);
    assert.equal((await request(prefix + 'locked', 'POST', {})).status, 405);
    assert.equal((await request(legacy + 'details?meetingId=demo', 'POST', { unexpected: true })).status, 400);
    assert.deepEqual(await (await request(prefix + 'locked')).json(), { error: 'Busy' });
    assert.equal((await request(path + '?projectId=other')).status, 400);
    assert.equal((await request(path + '?meetingId=demo')).status, 400);
    const page = prefix + 'page?cursor=abc%201';
    assert.deepEqual(await (await request(page)).json(), { id: project.id, input: { cursor: 'abc 1' } });
    for (const url of [page + '&cursor=2', page + '&extra=x', page + '&project%49d=other', path + '?cursor=1'])
        assert.equal((await request(url)).status, 400, url);
    for (const input of [{ projectId: 'other' }, { projectId: project.id }, null, []])
        assert.equal((await request(path, 'PUT', input)).status, 400);
    assert.equal((await request(path, 'POST', {}, { Origin: 'https://other.invalid' })).status, 403);
    assert.equal((await request(path, 'POST', {}, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await request(path, 'POST', { text: 'a'.repeat(17000) })).status, 413);
    assert.deepEqual(await (await request(legacy + 'details?meetingId=demo')).json(), { id: 'demo' });
    assert.deepEqual(await (await request(legacy + 'config', 'PUT', { value: 1 })).json(), { value: 1 });
    assert.equal(calls, 3);
    const entered = new Promise<AbortSignal>(resolve => { started = resolve; });
    const pending = request(prefix + 'wait');
    const signal = await entered;
    const before = plugins.get('reports').activationRevision;
    await plugins.setEnabled('reports', false);
    assert.equal(signal.aborted, true);
    assert.equal((await request(path)).status, 409);
    await plugins.setEnabled('reports', true);
    assert.notEqual(plugins.get('reports').activationRevision, before);
    assert.equal((await pending).status, 409);
    assert.equal((await request(path)).status, 200);

    const client = new AbortController();
    const waiting = new Promise<AbortSignal>(resolve => { started = resolve; });
    const disconnected = fetch(base + prefix + 'wait', { headers: auth, signal: client.signal });
    const handler = await waiting;
    const aborted = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Disconnect did not cancel the handler')), 1500);
        handler.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    client.abort();
    await assert.rejects(disconnected, { name: 'AbortError' });
    await aborted;
});
