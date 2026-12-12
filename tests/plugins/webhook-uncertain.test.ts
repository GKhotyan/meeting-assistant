import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Controller } from '../../src/core/meetings/controller';
import { webhookConnection } from '../../src/infrastructure/settings/outgoing-webhooks';
import { composeServices } from '../../src/server/composition';

for (const failure of [408, 500, 502, 503, 504, 302, 'timeout', 'network']) {
    test('D08 keeps ' + failure + ' unconfirmed across restart and confirmed retries', async t => {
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
        let outcome = failure;
        const transport = t.mock.method(globalThis, 'fetch', async () => {
            if (outcome === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
            if (outcome === 'network') throw new TypeError('Connection lost');
            return new Response(null, { status: Number(outcome) });
        });
        const boot = () => composeServices(new Controller(root, () => { throw Error('Unexpected worker'); }));
        let app = boot();
        t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
        await app.ready;
        await app.plugins.setEnabled('outgoing-webhooks', true);
        const status = () => app.plugins.route('outgoing-webhooks', 'status', 'demo') as Promise<{ status: string; confirmation: string }>;
        const send = (confirmation?: string) => app.plugins.route('outgoing-webhooks', confirmation ? 'send-again' : 'send',
            'demo', 'POST', async () => confirmation ? { confirmRetry: true, confirmation } : {}) as Promise<{ status?: string; sent: boolean }>;
        assert.equal((await send()).status, 'unconfirmed');
        const first = await status();
        assert.equal(first.status, 'unconfirmed');
        assert.ok(first.confirmation);
        await assert.rejects(send(), /duplicate/);
        await app.close();
        app = boot();
        await app.ready;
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
