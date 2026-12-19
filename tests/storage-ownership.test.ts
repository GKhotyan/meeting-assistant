import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

function launch(t: TestContext, root: string, port = 0, path = process.env.PATH) {
    const child = spawn(process.execPath, ['--import', 'tsx', '--require', './tests/support/ownership-worker.cjs', 'src/server/main.ts'],
        { env: { PATH: path, DATA_DIR: root, HOST: '127.0.0.1', PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    let log = '';
    child.stderr.on('data', chunk => { log += chunk; });
    child.stdout.on('data', chunk => { log += chunk; });
    t.after(async () => {
        if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
        await closed;
    });
    return {
        async ready() {
            for (let i = 0; i < 250 && child.exitCode === null; i++) {
                const match = /listening on port (\d+)/.exec(log);
                if (match) return Number(match[1]);
                await delay(40);
            }
            throw Error('Server did not start. ' + log);
        },
        async rejected() {
            assert.deepEqual(await Promise.race([closed, delay(8000, 'timeout', { ref: false })]), [1, null]);
            assert.match(log, /^Storage ownership unavailable\.[^\n]+\n$/);
        },
        async stop(signal: 'SIGTERM' | 'SIGKILL') {
            child.kill(signal);
            assert.deepEqual(await closed, signal === 'SIGTERM' ? [0, null] : [null, signal]);
        },
    };
}

function snapshot(root: string) {
    return readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
        const path = join(root, name);
        const stat = statSync(path);
        return [name, stat.mode, stat.ino, stat.mtimeMs, stat.isFile() && readFileSync(path)];
    });
}

test('a missing lock helper prevents startup before any recovery or directory creation', async t => {
    const root = mkdtempSync(join(tmpdir(), 'ownership-no-helper-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, 'settings.json'), '{"botName":"Test"}');
    const before = snapshot(root);
    await launch(t, root, 0, root).rejected();
    assert.deepEqual(snapshot(root), before);
});

for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    test('exclusive ownership before recovery, shared archive and restart after ' + signal, { timeout: 35000 }, async t => {
        const root = mkdtempSync(join(tmpdir(), 'ownership-'));
        const other = mkdtempSync(join(tmpdir(), 'ownership-other-'));
        t.after(() => {
            rmSync(other, { recursive: true, force: true });
            rmSync(root, { recursive: true, force: true });
        });
        const archive = join(root, 'recordings');
        mkdirSync(archive);
        symlinkSync(archive, join(other, 'recordings'));
        for (const dir of [root, other]) {
            writeFileSync(join(dir, 'settings.json'), '{"botName":"Test"}');
            writeFileSync(join(dir, 'schedules.json'), '[]');
        }
        const owner = launch(t, root);
        const port = await owner.ready();
        const base = 'http://127.0.0.1:' + port + '/api';
        const post = (path: string, value: unknown) => fetch(base + path, { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
        const meetingUrl = 'https://zoom.us/j/987654321';
        assert.equal((await post('/schedules', { meetingUrl, name: 'Weekly', weekdays: [1], time: '10:00', enabled: false })).status, 201);
        const response = await post('/sessions', { meetingUrl, botName: 'Test' });
        assert.equal(response.status, 201);
        const { id } = await response.json();
        const directory = join(archive, readdirSync(archive).find(name => name.endsWith(id))!);
        const status = () => JSON.parse(readFileSync(join(directory, 'session.json'), 'utf8')).status;
        for (let i = 0; i < 150 && status() !== 'recording'; i++) await delay(25);
        assert.equal(status(), 'recording');
        const before = [snapshot(root), snapshot(other)];
        for (const dir of [root, other]) {
            for (const listen of [port, 0]) await launch(t, dir, listen).rejected();
        }
        assert.deepEqual([snapshot(root), snapshot(other)], before);
        await owner.stop(signal);
        if (signal === 'SIGKILL') {
            await launch(t, other).rejected();
            assert.equal(status(), 'recording');
            writeFileSync(join(directory, 'release'), '');
            for (let i = 0; i < 100 && !existsSync(join(directory, 'finished')); i++) await delay(25);
            assert.ok(existsSync(join(directory, 'finished')));
        }
        const restart = launch(t, root, port);
        await restart.ready();
        assert.equal(status(), signal === 'SIGKILL' ? 'interrupted' : 'completed');
        assert.equal((await (await fetch(base + '/schedules')).json()).schedules.length, 1);
        await restart.stop('SIGTERM');
    });
}
