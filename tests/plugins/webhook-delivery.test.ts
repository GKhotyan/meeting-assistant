import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { Controller } from '../../src/core/meetings/controller';
import { createApp } from '../../src/server/app';

const listen = async (server: ReturnType<typeof createServer>) => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
};
const close = (server: ReturnType<typeof createServer>) =>
    new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });

test('unconfirmed webhook deliveries block ordinary and stale retries across restart', async t => {
    const root = mkdtempSync(join(tmpdir(), 'webhook-delivery-'));
    const date = '2026-03-08T10:00:00Z';
    const result = { text: 'Synthetic summary.', provider: 'openai', model: 'gpt-4.1', prompt: '', createdAt: date, transcriptHash: 'fixture' };
    const save = (id: string, version: typeof result) => writeFileSync(join(root, 'recordings', id, 'summary.json'),
        JSON.stringify({ status: 'completed', result: version }));
    for (const id of ['one', 'two']) {
        const directory = join(root, 'recordings', id);
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, 'session.json'), JSON.stringify({
            id, meetingName: 'Weekly', botName: 'Fixture', status: 'completed', createdAt: date, files: [],
        }));
        save(id, result);
    }

    const received: { url?: string; token?: string | string[]; body: unknown }[] = [];
    let drop = true;
    let hold: Promise<void> | undefined;
    let started: (() => void) | undefined;
    let release: (() => void) | undefined;
    const receiver = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        received.push({ url: req.url, token: req.headers['x-api-key'], body: JSON.parse(body) });
        started?.();
        await hold;
        if (drop) res.destroy();
        else res.writeHead(204).end();
    });
    const target = await listen(receiver);
    const start = () => createApp(new Controller(root, () => { throw Error('No live meetings'); }), {
        publicDir: join(process.cwd(), 'public'),
    });
    let server = start();
    let base = await listen(server);
    t.after(async () => {
        release?.();
        await close(server);
        await close(receiver);
        rmSync(root, { recursive: true, force: true });
    });
    const endpoint = '/api/plugins/outgoing-webhooks/';
    const request = (path: string, method = 'GET', body?: object) => fetch(base + endpoint + path, {
        method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const token = 'receiver-fixture-token';
    const path = '/webhook/fixture?receiver=private-fixture-selector';
    const configure = async (url: string, apiKey = token) => assert.equal((await request('connection', 'PUT', {
        url, token: apiKey, mapping: [{ field: 'meeting_key', key: 'meeting_key' }, { field: 'summary', key: 'summary' }],
    })).status, 200);
    const send = async (id = 'one') => request('send?meetingId=' + id, 'POST', {
        formVersion: (await (await request('status?meetingId=' + id)).json()).formVersion,
    });
    const retry = async (body: object) => request('send-again?meetingId=one', 'POST', {
        formVersion: (await status()).formVersion, ...body,
    });
    const status = async () => {
        const response = await request('status?meetingId=one');
        assert.equal(response.status, 200);
        return response.json();
    };
    assert.equal((await request('enabled', 'PUT', { enabled: true })).status, 200);
    await configure(target + path);
    assert.equal((await (await send()).json()).status, 'unconfirmed');
    const blocked = await send();
    assert.equal(blocked.status, 409);
    assert.match((await blocked.json()).error, /may have.*n8n/i);
    assert.equal(received.length, 1);

    const uncertain = await status();
    assert.equal(uncertain.status, 'unconfirmed');
    assert.match(uncertain.confirmation, /^[0-9a-f-]{36}$/);
    const storage = join(root, 'plugins', 'outgoing-webhooks');
    const [file] = readdirSync(storage);
    const stored = readFileSync(join(storage, file), 'utf8');
    assert.ok(stored.includes(uncertain.confirmation));
    for (const secret of [token, target, 'private-fixture-selector'])
        assert.ok(!file.includes(secret) && !stored.includes(secret));

    const storageFile = join(storage, file);
    writeFileSync(storageFile, '{"schemaVersion":');
    assert.equal((await send()).status, 409);
    assert.equal(received.length, 1);
    writeFileSync(storageFile, stored);

    await close(server);
    server = start();
    base = await listen(server);
    assert.deepEqual(await status(), uncertain);
    assert.equal((await send()).status, 409);
    assert.equal((await retry({ confirmation: uncertain.confirmation })).status, 409);
    assert.equal(received.length, 1);

    drop = false;
    const confirmed = { confirmRetry: true, confirmation: uncertain.confirmation };
    assert.equal((await (await send('two')).json()).sent, true);
    save('one', { ...result, createdAt: '2026-03-08T12:00:00Z' });
    assert.equal((await retry(confirmed)).status, 409);
    assert.equal((await (await send()).json()).sent, true);
    save('one', result);

    await configure(target + '/webhook/different');
    assert.equal((await retry(confirmed)).status, 409);
    assert.equal((await (await send()).json()).sent, true);
    await configure(target + path, 'rotated-fixture-token');
    assert.equal((await send()).status, 409);
    assert.equal(received.length, 4);

    hold = new Promise(resolve => { release = resolve; });
    const atReceiver = new Promise<void>(resolve => { started = resolve; });
    const rotated = { ...confirmed, formVersion: (await status()).formVersion };
    const first = retry(rotated);
    await atReceiver;
    const duplicate = await retry(rotated);
    assert.equal(duplicate.status, 409);
    assert.match((await duplicate.json()).error, /already being sent/i);
    assert.equal(received.length, 5);
    release!();
    assert.equal((await (await first).json()).sent, true);
    assert.equal((await retry(confirmed)).status, 409);
    assert.equal(received.length, 5);
    assert.deepEqual(received[4], {
        url: path, token: 'rotated-fixture-token', body: { meeting_key: 'weekly:2026-03-08', summary: result.text },
    });

    await t.test('a process interrupted after n8n accepts the POST leaves a durable block', { timeout: 10000 }, async t => {
        await close(server);
        const child = spawn(process.execPath, ['--import', 'tsx', '-e', `
            const { Controller } = require('./src/core/meetings/controller.ts');
            const { createApp } = require('./src/server/app.ts');
            const app = createApp(new Controller(process.env.WEBHOOK_TEST_ROOT, () => { throw Error('No live meetings'); }), {
                publicDir: require('node:path').join(process.cwd(), 'public'),
            });
            app.listen(0, '127.0.0.1', () => process.send(app.address().port));
        `], { env: { ...process.env, WEBHOOK_TEST_ROOT: root }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
        const exited = once(child, 'exit');
        t.after(async () => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            await exited;
        });
        const [port] = await once(child, 'message', { signal: AbortSignal.timeout(5000) });
        base = 'http://127.0.0.1:' + port;

        hold = new Promise(resolve => { release = resolve; });
        const accepted = new Promise<void>(resolve => { started = resolve; });
        const interrupted = assert.rejects(send());
        await accepted;
        assert.equal(received.length, 6);
        child.kill('SIGKILL');
        assert.deepEqual(await exited, [null, 'SIGKILL']);
        await interrupted;
        release!();
        hold = undefined;

        server = start();
        base = await listen(server);
        assert.equal((await status()).status, 'unconfirmed');
        assert.equal((await send()).status, 409);
        assert.equal(received.length, 6);
    });
});
