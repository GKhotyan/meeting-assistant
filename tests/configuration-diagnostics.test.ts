import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCipheriv, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

const password = 'f05-synthetic-password';
const token = 'f05-synthetic-token';
const url = 'https://zoom.us/j/987654321?pwd=' + password;
const malformed = Buffer.from('{"url":"' + url + '",\n"token":"' + token + '",');
const args = ['--import', 'tsx', 'src/server/main.ts'];
const env = (root: string, port = 0) => ({ PATH: process.env.PATH, DATA_DIR: root, PORT: String(port), APP_PASSWORD: password });

function checkChannel(contents: string, channel: string) {
    const basicCredential = Buffer.from('assistant:' + password).toString('base64');
    for (const [label, marker] of Object.entries({ password, token, url, hostPath: '/j/987654321', basicCredential }))
        assert.ok(!contents.includes(marker), channel + ' exposed the ' + label + ' fixture');
    assert.doesNotMatch(contents, /SyntaxError|ERR_ENCODING_INVALID_ENCODED_DATA/);
}

function fixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), 'ma-config-diagnostics-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const saved = new Map<string, Buffer>();
    return {
        root,
        write(file: string, bytes: Buffer) {
            const path = join(root, file);
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, bytes);
            saved.set(path, bytes);
        },
        checkFiles() {
            for (const [path, bytes] of saved)
                assert.ok(readFileSync(path).equals(bytes), basename(path) + ' bytes changed');
            for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
                if (entry.name === 'worker.log') checkChannel(readFileSync(join(entry.parentPath, entry.name), 'utf8'), 'worker log');
                assert.notEqual(entry.name, 'worker.log', 'Configuration errors must not start a recording worker');
            }
        },
    };
}

const validRule = { id: 'legacy-id', name: 'Weekly', meetingUrl: url, weekdays: [1], time: '10:00', enabled: false };
for (const { file, subsystem, cases } of [
    { file: 'settings.json', subsystem: 'Recording', cases: [
        ['Invalid JSON', Buffer.from('{"botName":"' + token + '",')],
        ['Invalid UTF-8', Buffer.concat([malformed, Buffer.from([0xff])])],
        ['Invalid configuration', Buffer.from(JSON.stringify({ botName: token, recordingMode: url }))],
        ['Invalid configuration', Buffer.from('null')],
        ['Read error', undefined],
    ] as const },
    { file: 'schedules.json', subsystem: 'Scheduler', cases: [
        ['Invalid JSON', Buffer.from('[{"meetingUrl":"' + url + '",')],
        ['Invalid UTF-8', Buffer.concat([malformed, Buffer.from([0xff])])],
        ['Invalid configuration', Buffer.from(JSON.stringify([{ ...validRule, timeZone: token }]))],
        ['Invalid configuration', Buffer.from(JSON.stringify([{ ...validRule, meetingUrl: [url] }]))],
        ['Invalid configuration', Buffer.from(JSON.stringify([validRule, validRule]))],
        ['Invalid configuration', Buffer.from('null')],
        ['Read error', undefined],
    ] as const },
]) {
    for (const [index, [category, bytes]] of cases.entries()) {
        test(file + ' reports ' + category + ' safely (' + (index + 1) + ')', { timeout: 15000 }, async t => {
            const data = fixture(t);
            if (bytes) data.write(file, bytes);
            else {
                data.write(token, malformed);
                symlinkSync(token, join(data.root, file));
            }
            const app = await start(t, data.root);
            const expected = subsystem + ': ' + category + ' in ' + file +
                '. Check file access or restore a known-good copy from backup, then restart the application.';
            const response = await app.request('/sessions?view=cards');
            assert.equal(response.status, 200);
            assert.equal(response.body.readOnly, expected);
            assert.equal((await app.request('/settings', { botName: 'Replacement' })).status, 503);
            await app.stop();
            assert.equal(app.output.stderr.trim(), expected);
            assert.match(app.output.stdout, /^Meeting Assistant listening on port [0-9]+\n$/);
            assert.equal(readdirSync(data.root).includes('recordings'), false);
            data.checkFiles();
        });
    }
}

async function start(t: TestContext, root: string) {
    const listener = createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    assert.ok(address && typeof address !== 'string');
    const { port } = address;
    await new Promise<void>(resolve => listener.close(() => resolve()));

    const child = spawn(process.execPath, args, { env: env(root, port), stdio: ['ignore', 'pipe', 'pipe'] });
    const output = { stdout: '', stderr: '' };
    const closed = once(child, 'close');
    async function stop() {
        child.kill('SIGTERM');
        const [code, signal] = await closed;
        checkChannel(output.stdout, 'stdout');
        checkChannel(output.stderr, 'stderr');
        assert.equal(signal, null);
        assert.equal(code, 0);
    }
    t.after(async () => {
        if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
        await closed;
    });
    let ready!: () => void;
    const listening = new Promise<void>(resolve => { ready = resolve; });
    child.stdout.setEncoding('utf8').on('data', chunk => {
        output.stdout += chunk;
        if (output.stdout.includes('Meeting Assistant listening')) ready();
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { output.stderr += chunk; });
    assert.equal(await Promise.race([listening.then(() => 'listening'), closed.then(() => 'closed')]), 'listening');
    const origin = 'http://127.0.0.1:' + port;
    return {
        stop, output, origin,
        async request(path: string, input?: unknown, method = 'PUT') {
            const response = await fetch(origin + '/api' + path, {
                method: input === undefined ? 'GET' : method,
                headers: { Authorization: 'Basic ' + Buffer.from('assistant:' + password).toString('base64'),
                    Origin: origin, 'Content-Type': 'application/json' },
                body: input === undefined ? undefined : JSON.stringify(input),
                signal: AbortSignal.timeout(3000),
            });
            const body = await response.text();
            checkChannel(body, path + ' HTTP response');
            return { status: response.status, body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(body) : body };
        },
    };
}

function encrypt(plaintext: Buffer, key: Buffer) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.from(JSON.stringify({ version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64') }));
}

test('live HTTP settings reject corrupt credentials, provider and plugin files with safe diagnostics', { timeout: 15000 }, async t => {
    const data = fixture(t);
    const key = randomBytes(32);
    data.write('secrets/master.key', key);
    data.write('settings/api-keys.json', malformed);
    data.write('settings/plugins.json', malformed);
    data.write('settings/whisper.json', malformed);
    data.write('settings/gigaam.json', Buffer.from(JSON.stringify(url)));
    data.write('settings/storage-cleanup.json', malformed);
    const app = await start(t, data.root);
    for (const [path, status, file, subsystem, category] of [
        ['/settings/ai', 409, 'settings/api-keys.json', 'Credentials', 'Invalid JSON'],
        ['/settings/deepgram', 409, 'settings/api-keys.json', 'Credentials', 'Invalid JSON'],
        ['/settings/zoom', 409, 'settings/api-keys.json', 'Credentials', 'Invalid JSON'],
        ['/settings/whisper', 500, 'settings/whisper.json', 'Whisper', 'Invalid JSON'],
        ['/settings/gigaam', 500, 'settings/gigaam.json', 'GigaAM', 'Invalid configuration'],
        ['/settings/storage', 409, 'settings/storage-cleanup.json', 'Storage cleanup', 'Invalid JSON'],
    ] as const) {
        const response = await app.request(path);
        assert.equal(response.status, status);
        assert.ok(response.body.error.includes(file));
        assert.ok(response.body.error.includes(subsystem));
        assert.ok(response.body.error.includes(category));
        assert.match(response.body.error, /restore/i);
    }
    const plugins = await app.request('/plugins');
    assert.equal(plugins.status, 200);
    for (const plugin of plugins.body.plugins) {
        assert.equal(plugin.status, 'error');
        assert.match(plugin.error, /Plugin settings: Invalid JSON in settings\/plugins\.json.*restore/i);
    }
    assert.equal((await app.request('/plugins/jira/enabled', { enabled: true })).status, 409);
    assert.equal((await app.request('/settings/whisper', { address: 'http://localhost:9000' })).status, 500);
    assert.equal((await app.request('/settings/gigaam', {}, 'DELETE')).status, 500);
    assert.equal((await app.request('/settings/deepgram', { apiKey: 'replacement' })).status, 409);
    // The nonexistent project also blocks launch if a regression skips the credential check.
    const meeting = await app.request('/sessions', { meetingUrl: url, botName: 'Test', projectId: 'missing-test-project' }, 'POST');
    assert.equal(meeting.status, 409);
    assert.match(meeting.body.error, /Credentials: Invalid JSON in settings\/api-keys\.json/);
    data.checkFiles();

    data.write('settings/api-keys.json', encrypt(malformed, key));
    assert.match((await app.request('/settings/ai')).body.error, /Invalid JSON.*api-keys\.json/);
    data.checkFiles();
    data.write('settings/api-keys.json', encrypt(Buffer.concat([malformed, Buffer.from([0xff])]), key));
    assert.match((await app.request('/settings/ai')).body.error, /Invalid UTF-8.*api-keys\.json/);
    data.checkFiles();
    data.write('settings/api-keys.json', encrypt(Buffer.from(JSON.stringify(token)), key));
    assert.match((await app.request('/settings/ai')).body.error, /Invalid configuration.*api-keys\.json/);
    data.checkFiles();
    data.write('settings/api-keys.json', encrypt(Buffer.from(JSON.stringify({
        openAICompatibleModels: [{ id: '01234567-89ab-cdef-0123-456789abcdef', baseUrl: url, apiKey: token, model: 'test', name: 'Test' }],
    })), key));
    assert.match((await app.request('/settings/ai/compatible-models')).body.error, /OpenAI-compatible models.*api-keys\.json/i);
    data.checkFiles();
    data.write('settings/api-keys.json', encrypt(Buffer.from(JSON.stringify({ zoom: { email: { token, url } } })), key));
    const zoom = await app.request('/settings/zoom');
    assert.equal(zoom.status, 400);
    assert.match(zoom.body.error, /Zoom account: Invalid configuration in settings\/api-keys\.json/);
    data.checkFiles();
    data.write('secrets/master.key', Buffer.from(password));
    assert.match((await app.request('/settings/zoom')).body.error, /secrets\/master\.key.*restore/i);
    await app.stop();
    data.checkFiles();
});

test('enabled plugins expose safe diagnostics for damaged scoped and encrypted settings', { timeout: 15000 }, async t => {
    const data = fixture(t);
    const key = randomBytes(32);
    data.write('secrets/master.key', key);
    data.write('settings/api-keys.json', encrypt(malformed, key));
    data.write('settings/plugins.json', Buffer.from(JSON.stringify({ version: 1, plugins: {
        'ai-screen-analysis': { enabled: true, settings: {} },
        jira: { enabled: true, settings: {} },
        'outgoing-webhooks': { enabled: true, settings: {} },
    } })));
    data.write('plugins/ai-screen-analysis/model-settings.json', malformed);
    const policyFile = 'plugins/ai-screen-analysis/request-policy.json';
    data.write(policyFile, Buffer.from(JSON.stringify({ maxAttempts: token, retryPolicy: url })));
    // Unknown top-level settings cannot escape through a successful settings response.
    data.write('settings.json', Buffer.from(JSON.stringify({ botName: 'Legacy bot', token, url })));
    const app = await start(t, data.root);
    assert.deepEqual((await app.request('/settings')).body, { botName: 'Legacy bot', recordingMode: 'video' });
    for (const endpoint of ['/plugins/jira/connection', '/plugins/outgoing-webhooks/connection']) {
        const response = await app.request(endpoint);
        assert.equal(response.status, 409);
        assert.match(response.body.error, /Credentials: Invalid JSON in settings\/api-keys\.json/);
    }
    const model = await app.request('/plugins/ai-screen-analysis/model');
    assert.equal(model.status, 502);
    assert.match(model.body.error, /AI Screen Analysis: Invalid JSON in plugins\/ai-screen-analysis\/model-settings\.json/);
    const policy = await app.request('/plugins/ai-screen-analysis/request-policy', { maxAttempts: 10, retryPolicy: 'none' });
    assert.equal(policy.status, 409);
    assert.match(policy.body.error, /Invalid configuration in plugins\/ai-screen-analysis\/request-policy\.json/);
    await app.stop();
    data.checkFiles();
});

test('read-only archive preserves interrupted work, journal, permissions and keys until a clean restart', { timeout: 20000 }, async t => {
    const data = fixture(t);
    const createdAt = '2026-01-01T10:00:00Z';
    const dir = 'recordings/Weekly_demo/';
    const audio = { id: 'audio', kind: 'audio', name: 'audio.webm', status: 'ready', startedAtMs: 1, endedAtMs: 2, bytes: 5 };
    const write = (file: string, value: unknown) => data.write(file, Buffer.from(JSON.stringify(value)));
    write('settings.json', { botName: 'Legacy' });
    write('schedules.json', [validRule, validRule]);
    write('settings/plugins.json', { version: 1, plugins: { jira: { enabled: true, settings: {} } } });
    write('settings/storage-cleanup.json', { enabled: true, nextRunAt: createdAt, days: 1, types: ['audio'], protectAudio: false });
    data.write('settings/api-keys.json', malformed);
    data.write('secrets/master.key', Buffer.from(token));
    write(dir + 'session.json', { id: 'demo', status: 'recording', createdAt, botName: 'Test', scheduleId: 'legacy-id',
        meetingName: 'Weekly', files: [audio, { ...audio, id: 'gone', name: 'gone.webm' }] });
    write(dir + 'media-cleanup.pending.json', ['gone']);
    write(dir + 'automation.json', { status: 'running', completed: [], currentStep: 'core:summary' });
    write(dir + 'transcription.json', { status: 'processing', transcript: { createdAt, model: 'nova-3', audioFile: audio.name,
        language: 'en', diarize: false, text: 'Previous transcript', segments: [] } });
    write(dir + 'summary.json', { status: 'processing', result: { createdAt, provider: 'openai', model: 'test',
        prompt: 'Test', transcriptHash: 'old', text: 'Previous summary' } });
    data.write(dir + audio.name, Buffer.from('audio'));
    const inventory = () => readdirSync(data.root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
        const stat = statSync(join(data.root, name), { bigint: true });
        return [name, stat.mode, stat.ino, stat.mtimeNs, stat.ctimeNs];
    });
    const before = inventory();
    const app = await start(t, data.root);
    const session = '/sessions/demo';
    for (const path of ['/', '/api/sessions', '/api/sessions/demo/files/audio', '/api/sessions/demo/summary/download'])
        assert.equal((await fetch(app.origin + path)).status, 401);
    for (const path of ['/sessions', '/sessions?view=cards', session, session + '/storage', session + '/transcription', session + '/summary']) {
        const { status, body } = await app.request(path);
        assert.equal(status, 200, path);
        if (path === session) assert.equal(body.status, 'interrupted');
        if (path.endsWith('/transcription')) {
            assert.equal(body.status, 'interrupted');
            assert.equal(body.transcript.text, 'Previous transcript');
        }
        if (path.endsWith('/summary')) {
            assert.equal(body.status, 'interrupted');
            assert.equal(body.result.text, 'Previous summary');
            assert.equal(body.formVersion, undefined);
        }
    }
    assert.equal((await app.request(session + '/files/audio?play=1')).body, 'audio');
    assert.equal((await app.request(session + '/summary/download')).body, 'Previous summary');
    for (const path of ['/providers', '/settings/zoom', '/settings/ai', '/plugins/jira/connection', '/settings/storage'])
        assert.equal((await app.request(path)).status, 503);
    for (const path of ['/sessions', session + '/transcription', session + '/summary', '/schedules', '/projects',
        '/settings/storage/cleanup', '/settings/storage/recovery/cleanup', '/plugins/outgoing-webhooks/send?meetingId=demo'])
        assert.equal((await app.request(path, {}, 'POST')).status, 503);
    assert.equal((await app.request(session, {}, 'DELETE')).status, 503);
    assert.equal((await app.request('/plugins/jira/enabled', { enabled: true })).status, 503);
    assert.equal((await app.request('/settings', { botName: 'Test' })).status, 503);
    await app.stop();
    data.checkFiles();
    assert.deepEqual(inventory(), before);

    write('settings/storage-cleanup.json', { enabled: false, days: 1, types: ['audio'], protectAudio: false });
    write('schedules.json', []);
    const restored = await start(t, data.root);
    assert.equal((await restored.request('/settings', { botName: 'Restored' })).status, 200);
    assert.equal((await restored.request(session)).body.files.length, 1);
    assert.equal(JSON.parse(readFileSync(join(data.root, dir, 'session.json'), 'utf8')).status, 'interrupted');
    await restored.stop();
});
