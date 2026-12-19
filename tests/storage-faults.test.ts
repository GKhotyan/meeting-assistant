import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CredentialStore } from '../src/infrastructure/security/credential-store';
import { ScopedStore } from '../src/infrastructure/storage/scoped-store';
import { Controller } from '../src/core/meetings/controller';
import { openReadyFile } from '../src/core/recording/access';
import { composeServices } from '../src/server/composition';

function temporary(t: TestContext) {
    const root = fs.mkdtempSync(join(tmpdir(), 'storage-faults-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

test('R07 credential replacement cleans up after rename failure and retains both original files', t => {
    const root = temporary(t);
    const store = new CredentialStore(root);
    store.write({ saved: true });
    const files = ['settings/api-keys.json', 'secrets/master.key'];
    const bytes = () => files.map(path => fs.readFileSync(join(root, path)));
    const original = bytes();
    t.mock.method(fs, 'renameSync', () => { throw Error('disk full'); });
    assert.throws(() => store.write({ saved: false }));
    assert.deepEqual(bytes(), original);
    assert.deepEqual(new CredentialStore(root).read(), { saved: true });
    assert.deepEqual(fs.readdirSync(join(root, 'settings')), ['api-keys.json']);
});

test('R07 exclusive create collision does not unlink another writer’s temporary file', t => {
    const root = temporary(t);
    const open = fs.openSync;
    let occupied = '';
    t.mock.method(fs, 'openSync', (path: string, flags: string, mode: number) => {
        if (String(path).endsWith('.tmp') && !occupied) {
            occupied = path;
            fs.writeFileSync(path, 'other');
        }
        return open(path, flags, mode);
    });
    assert.throws(() => new ScopedStore(root).write(['demo.json'], {}), { code: 'EEXIST' });
    assert.equal(fs.readFileSync(occupied, 'utf8'), 'other');
});

test('R07 archived media and plugin reads never open blocking descriptors or accept hard links', t => {
    const root = temporary(t);
    const dir = join(root, 'recordings/demo');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, 'session.json'), JSON.stringify({ id: 'demo', status: 'completed', createdAt: '2021-01-01',
        files: [{ id: 'audio', name: 'audio.webm', kind: 'audio', status: 'ready' }] }));
    const controller = new Controller(root, () => assert.fail());
    const audio = join(dir, 'audio.webm');
    const data = join(root, 'data.json');
    fs.writeFileSync(audio, 'audio');
    fs.writeFileSync(data, '{}');
    const open = fs.openSync;
    const flags: number[] = [];
    t.mock.method(fs, 'openSync', (path: string, value: number) => {
        flags.push(value);
        return open(path, value);
    });
    fs.closeSync(openReadyFile(controller, 'demo', 'audio').fd);
    const store = new ScopedStore(root);
    assert.deepEqual(store.read(['data.json']), {});
    assert.ok(flags.length >= 2 && flags.every(value => value & fs.constants.O_NONBLOCK));
    fs.linkSync(audio, audio + '.link');
    fs.linkSync(data, data + '.link');
    assert.throws(() => openReadyFile(controller, 'demo', 'audio'), { status: 404 });
    assert.throws(() => store.read(['data.json']));
});

test('R07 malformed processing snapshots and oversized files remain untouched', async t => {
    const root = temporary(t);
    const dir = join(root, 'recordings/demo');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, 'session.json'), JSON.stringify({ id: 'demo', status: 'completed', createdAt: '2021-01-01', files: [] }));
    const services = composeServices(new Controller(root, () => assert.fail()));
    const file = join(dir, 'transcription.json');
    try {
        for (const extra of [{ options: [] }, { mayIncurCharges: 'no' }, { transcript: { segments: [null] } }]) {
            const original = JSON.stringify({ status: 'processing', ...extra });
            fs.writeFileSync(file, original);
            assert.throws(() => services.transcriptions.get('demo'), { status: 409 });
            assert.equal(fs.readFileSync(file, 'utf8'), original);
        }
        fs.truncateSync(file, 160 * 1024 * 1024);
        const read = t.mock.method(fs, 'readSync', () => { throw Error('unexpected read'); });
        assert.throws(() => services.transcriptions.get('demo'), { status: 409 });
        assert.equal(read.mock.callCount(), 0);
    } finally { await services.close(); }
});

test('R07 refuses actual FIFOs before opening media, plugin JSON or credentials', { skip: process.platform === 'win32' }, t => {
    const root = temporary(t);
    const dir = join(root, 'recordings/demo');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(join(root, 'settings'));
    fs.writeFileSync(join(dir, 'session.json'), JSON.stringify({ id: 'demo', status: 'completed', createdAt: '2021-01-01',
        files: [{ id: 'audio', name: 'audio.webm', kind: 'audio', status: 'ready' }] }));
    const controller = new Controller(root, () => assert.fail());
    execFileSync('mkfifo', [join(root, 'demo.json'), join(dir, 'audio.webm'), join(root, 'settings/api-keys.json')]);
    // Guard against a hung regression if a future change tries opening a pipe.
    const open = t.mock.method(fs, 'openSync', () => { throw Error('unexpected open'); });
    assert.throws(() => openReadyFile(controller, 'demo', 'audio'), { status: 404 });
    assert.throws(() => new ScopedStore(root).read(['demo.json']));
    assert.throws(() => new CredentialStore(root).read());
    assert.equal(open.mock.callCount(), 0);
});

test('R07 partial write closes the descriptor, removes the temporary file and preserves the snapshot', t => {
    const root = temporary(t);
    const store = new ScopedStore(root);
    store.write(['state.json'], { version: 1 });
    let descriptor = -1;
    const fault = t.mock.method(fs, 'writeFileSync', (fd: number) => {
        descriptor = fd;
        fs.writeSync(fd, '{"version":');
        throw Object.assign(Error('disk full'), { code: 'ENOSPC' });
    });
    assert.throws(() => store.write(['state.json'], { version: 2 }), { code: 'ENOSPC' });
    fault.mock.restore();
    assert.ok(descriptor >= 0);
    assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
    assert.deepEqual(fs.readdirSync(root), ['state.json']);
    assert.deepEqual(store.read(['state.json']), { version: 1 });
});

test('R07 first key sync failure cannot publish ciphertext or replace a damaged key', t => {
    const root = temporary(t);
    const store = new CredentialStore(root);
    const fault = t.mock.method(fs, 'fsyncSync', () => { throw Error('sync failure'); });
    assert.throws(() => store.write({ saved: true }));
    fault.mock.restore();
    const master = join(root, 'secrets/master.key');
    assert.ok(!fs.existsSync(master));
    fs.writeFileSync(master, 'damaged');
    assert.throws(() => store.write({ saved: true }), { status: 409 });
    assert.equal(fs.readFileSync(master, 'utf8'), 'damaged');
    assert.ok(!fs.existsSync(join(root, 'settings/api-keys.json')));
});
