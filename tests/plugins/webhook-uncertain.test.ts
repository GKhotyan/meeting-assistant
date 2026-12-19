import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Controller } from '../../src/core/meetings/controller';
import { webhookConnection } from '../../src/infrastructure/settings/outgoing-webhooks';
import { composeServices } from '../../src/server/composition';

async function fixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), 'webhook-uncertain-'));
    const dir = join(root, 'recordings', 'demo');
    mkdirSync(dir, { recursive: true });
    const createdAt = '2026-01-01T10:00:00Z';
    writeFileSync(join(dir, 'session.json'), JSON.stringify({ id: 'demo', status: 'completed', createdAt, files: [] }));
    writeFileSync(join(dir, 'summary.json'), JSON.stringify({ status: 'completed', result: {
        text: 'Mock summary', model: 'mock', provider: 'mock', createdAt, prompt: '', transcriptHash: 'abc',
    } }));
    webhookConnection(root).save({ url: 'https://receiver.invalid/', token: 'fixture',
        mapping: [{ field: 'summary', key: 'summary' }] });
    const boot = () => composeServices(new Controller(root, () => { throw Error('Unexpected worker'); }));
    let app = boot();
    t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
    await app.ready;
    await app.plugins.setEnabled('outgoing-webhooks', true);
    const status = () => app.plugins.route('outgoing-webhooks', 'status', 'demo') as Promise<{ status: string; confirmation: string; formVersion: string }>;
    const send = (confirmation?: string) => app.plugins.route('outgoing-webhooks', confirmation ? 'send-again' : 'send',
        'demo', 'POST', async () => ({ formVersion: (await status()).formVersion, ...(confirmation && { confirmRetry: true, confirmation }) })) as Promise<{ status?: string; sent: boolean }>;
    return { root, status, send, async restart() {
        await app.close();
        app = boot();
        await app.ready;
    } };
}

for (const failure of [408, 500, 502, 503, 504, 302, 'timeout', 'network']) {
    test('D08 keeps ' + failure + ' unconfirmed across restart and confirmed retries', async t => {
        let outcome = failure;
        const transport = t.mock.method(globalThis, 'fetch', async () => {
            if (outcome === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
            if (outcome === 'network') throw new TypeError('Connection lost');
            return new Response(null, { status: Number(outcome) });
        });
        const { send, status, restart } = await fixture(t);
        assert.equal((await send()).status, 'unconfirmed');
        const first = await status();
        assert.equal(first.status, 'unconfirmed');
        assert.ok(first.confirmation);
        await assert.rejects(send(), /duplicate/);
        await restart();
        assert.deepEqual(await status(), first);
        await assert.rejects(send(), /duplicate/);
        assert.equal(transport.mock.callCount(), 1);
        assert.equal((await send(first.confirmation)).status, 'unconfirmed');
        const second = await status();
        assert.notEqual(second.confirmation, first.confirmation);
        await assert.rejects(send(first.confirmation), /duplicate/);
        await assert.rejects(send(), /duplicate/);
        assert.equal(transport.mock.callCount(), 2);
        outcome = 401;
        assert.equal((await send(second.confirmation)).status, 'unconfirmed');
        outcome = 204;
        assert.equal((await send((await status()).confirmation)).sent, true);
        assert.equal((await status()).status, 'ready');
        outcome = 401;
        assert.equal((await send()).sent, false);
        assert.equal((await status()).status, 'ready');
        assert.equal(transport.mock.callCount(), 5);
    });
}

function failMarkerRename(t: TestContext, root: string, status: 'unconfirmed' | 'ready') {
    const rename = fs.renameSync;
    const directory = join(root, 'plugins', 'outgoing-webhooks');
    let failures = 0;
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        const destination = String(to);
        if (dirname(destination) === directory && basename(destination).startsWith('delivery-') &&
            JSON.parse(fs.readFileSync(from, 'utf8')).status === status) {
            failures++;
            throw Object.assign(Error('Storage is full'), { code: 'ENOSPC' });
        }
        rename(from, to);
    });
    return () => failures;
}

test('D08 does not POST if the unconfirmed marker cannot be committed', async t => {
    const { root, send, status } = await fixture(t);
    const failures = failMarkerRename(t, root, 'unconfirmed');
    const transport = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
    await assert.rejects(send(), /Cannot save webhook delivery status/);
    assert.equal(failures(), 1);
    assert.equal(transport.mock.callCount(), 0);
    assert.equal((await status()).status, 'ready');
});

test('D08 retains the unconfirmed marker after HTTP 204 if the ready marker cannot be committed', async t => {
    const { root, send, status, restart } = await fixture(t);
    const failures = failMarkerRename(t, root, 'ready');
    const transport = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
    const result = await send();
    assert.equal(result.sent, false);
    assert.equal(result.status, 'unconfirmed');
    assert.equal(failures(), 1);
    assert.equal(transport.mock.callCount(), 1);
    const snapshot = await status();
    assert.equal(snapshot.status, 'unconfirmed');
    assert.ok(snapshot.confirmation);
    await restart();
    assert.deepEqual(await status(), snapshot);
    await assert.rejects(send(), /duplicate/);
    assert.equal(transport.mock.callCount(), 1);
});

for (const stage of ['file', 'directory']) {
    test('R07 blocks webhook POST when marker sync fails at ' + stage, async t => {
        const { send, status, restart } = await fixture(t);
        const transport = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
        const sync = fs.fsyncSync;
        const fault = t.mock.method(fs, 'fsyncSync', (fd: number) => {
            if (fs.fstatSync(fd).isDirectory() === (stage === 'directory')) throw Error('sync failure');
            sync(fd);
        });
        await assert.rejects(send(), /Cannot save webhook delivery status/);
        fault.mock.restore();
        assert.equal(transport.mock.callCount(), 0);
        await restart();
        assert.equal((await status()).status, stage === 'file' ? 'ready' : 'unconfirmed');
    });
}
