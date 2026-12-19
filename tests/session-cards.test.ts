import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Controller } from '../src/core/meetings/controller';
import { transcriptFingerprint } from '../src/core/summary/source';
import { composeServices } from '../src/server/composition';
import { createApp } from '../src/server/app';

async function fixture(t: TestContext, deepgramFetch?: typeof fetch) {
    const root = fs.mkdtempSync(join(tmpdir(), 'session-cards-'));
    const dir = join(root, 'recordings', 'Demo_one');
    fs.mkdirSync(dir, { recursive: true });
    const createdAt = '2026-01-01T10:00:00Z';
    const transcript = { audioFile: 'audio.webm', language: 'en', diarize: false, model: 'nova-3', createdAt, text: 'first', segments: [] };
    const result = { text: 'notes', provider: 'mock', model: 'mock', prompt: 'original', transcriptHash: transcriptFingerprint(transcript), createdAt };
    const write = (name: string, value: unknown) => fs.writeFileSync(join(dir, name + '.json'), JSON.stringify(value));
    write('session', { id: 'one', createdAt, meetingName: 'Demo', status: 'completed', botName: 'Bot', summaryPrompt: 'original',
        files: [{ id: 'audio', kind: 'audio', name: 'audio.webm', status: 'ready' }, { id: 'shot', name: 'frame.jpg', kind: 'screenshot' }], attempts: [] });
    write('transcription', { status: 'completed', transcript });
    write('summary', { status: 'completed', result });
    fs.writeFileSync(join(dir, 'audio.webm'), 'mock');
    const controller = new Controller(root, () => { throw Error('unexpected worker'); });
    const schedules = [{ id: 'rule', name: 'Rule', summaryPrompt: 'changed' }];
    const services = composeServices(controller, { schedules: () => schedules, deepgramFetch });
    const server = createApp(controller, { publicDir: root, services });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port + '/api/sessions';
    async function get(path: string) {
        const response = await fetch(url + path);
        assert.equal(response.status, 200);
        return response.json();
    }
    const card = async () => (await get('?view=cards')).sessions[0];
    return { dir, controller, services, schedules, card, write, result, transcript, get, url };
}

test('cards omit details, support conditional polling and preserve full list and detail routes', async t => {
    const { card, get, url } = await fixture(t);
    const first = await card();
    assert.equal(first.meetingName, 'Demo');
    for (const key of ['files', 'attempts', 'summaryPrompt']) assert.equal(key in first, false, key);
    assert.equal((await get('')).sessions[0].files.length, 2);
    assert.equal((await get('/one')).files[1].name, 'frame.jpg');
    const response = await fetch(url + '?view=cards');
    const tag = response.headers.get('etag');
    await response.text();
    assert.ok(tag);
    assert.equal((await fetch(url + '?view=cards', { headers: { 'If-None-Match': tag } })).status, 304);
    assert.equal((await fetch(url, { headers: { 'If-None-Match': tag } })).status, 200);
});

test('unchanged cards and prompt edits reuse derived file data, including legacy schedule links', async t => {
    const { controller, schedules, card } = await fixture(t);
    const first = await card();
    assert.equal(first.summary.stale, false);
    const reads = t.mock.method(fs, 'readSync');
    assert.deepEqual(await card(), first);
    assert.equal(reads.mock.callCount(), 0);
    controller.associateSchedule('one', 'rule', 'legacy-summary');
    const linked = await card();
    assert.notEqual(linked.detailVersion, first.detailVersion);
    assert.equal(linked.summary.stale, true);
    schedules[0].summaryPrompt = 'original';
    assert.equal((await card()).summary.stale, false);
    schedules[0].summaryPrompt = 'different';
    assert.equal((await card()).summary.stale, true);
    schedules.pop();
    assert.equal((await card()).summary.stale, false);
    assert.equal(reads.mock.callCount(), 0);
});

test('cards invalidate only the changed file, reject symlinks, recover and remove deleted meetings', async t => {
    const { dir, controller, card, write, result, transcript, url } = await fixture(t);
    assert.equal((await card()).summary.stale, false);
    const reads = t.mock.method(fs, 'readSync');
    const changed = { ...transcript, text: 'other' };
    write('transcription', { status: 'completed', transcript: changed });
    assert.equal((await card()).summary.stale, true);
    assert.equal(reads.mock.callCount(), 1);
    write('next', { status: 'completed', result: { ...result, transcriptHash: transcriptFingerprint(changed) } });
    fs.renameSync(join(dir, 'next.json'), join(dir, 'summary.json'));
    assert.equal((await card()).summary.stale, false);
    assert.equal(reads.mock.callCount(), 2);
    fs.unlinkSync(join(dir, 'transcription.json'));
    const missing = await card();
    assert.equal(missing.transcription.status, 'idle');
    assert.equal(missing.summary.stale, true);
    fs.symlinkSync('summary.json', join(dir, 'transcription.json'));
    assert.equal((await card()).transcription.status, 'failed');
    fs.unlinkSync(join(dir, 'transcription.json'));
    write('transcription', { status: 'completed', transcript: {} });
    assert.equal((await card()).transcription.invalidTranscript, true);
    fs.unlinkSync(join(dir, 'summary.json'));
    assert.deepEqual((await card()).summary, { status: 'idle', stale: false });
    controller.deleteSession('one');
    assert.equal(await card(), undefined);
    assert.equal((await fetch(url + '/one')).status, 404);
});

test('cards follow active, failed and successful replacements without losing the previous transcript', async t => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const { services, card } = await fixture(t, async () => {
        if (++calls === 1) { await pending; throw Error('mock failure'); }
        return Response.json({ results: { channels: [{ alternatives: [{ transcript: 'replacement' }] }] } });
    });
    services.deepgram.save('fixture-key');
    assert.equal((await card()).transcription.status, 'completed');
    services.transcriptions.start('one', {
            formVersion: services.transcriptions.form('one', ['deepgram']).destinations[0].formVersion,
        });
    try {
        assert.equal((await card()).transcription.status, 'processing');
    } finally { release(); }
    async function finished() {
        for (let i = 0; i < 100 && services.transcriptions.isRunning('one'); i++)
            await new Promise(resolve => setTimeout(resolve, 5));
        return card();
    }
    const failed = await finished();
    assert.deepEqual(failed.transcription, { status: 'failed', hasPreviousTranscript: true });
    assert.equal(failed.summary.stale, false);
    services.transcriptions.start('one', {
            formVersion: services.transcriptions.form('one', ['deepgram']).destinations[0].formVersion,
        });
    const completed = await finished();
    assert.equal(completed.transcription.status, 'completed');
    assert.equal(completed.summary.stale, true);
});

test('media cleanup changes the card version and invalidates the conditional response', async t => {
    const { get, url, dir, controller } = await fixture(t);
    const response = await fetch(url + '?view=cards');
    const before = (await response.json()).sessions[0];
    controller.prepareMediaCleanup('one', ['audio']);
    fs.unlinkSync(join(dir, 'audio.webm'));
    controller.finishMediaCleanup('one');
    const updated = await fetch(url + '?view=cards', { headers: { 'If-None-Match': response.headers.get('etag')! } });
    assert.equal(updated.status, 200);
    assert.notEqual((await updated.json()).sessions[0].detailVersion, before.detailVersion);
    assert.deepEqual((await get('/one')).files.map((file: { id: string }) => file.id), ['shot']);
});

test('processing markers recover once and a failed summary replacement retains freshness checks', async t => {
    const { card, write, result, transcript, get } = await fixture(t);
    await card();
    write('summary', { status: 'processing', result });
    write('transcription', { status: 'processing', transcript });
    const recovered = await card();
    assert.deepEqual(recovered.summary, { status: 'interrupted', stale: false });
    assert.deepEqual(recovered.transcription, { status: 'interrupted', hasPreviousTranscript: true });
    assert.equal((await get('/one/summary')).status, 'interrupted');
    write('summary', { status: 'failed', result });
    assert.deepEqual((await card()).summary, { status: 'failed', stale: false });
    write('summary', { status: 'completed', result: {} });
    assert.deepEqual((await card()).summary, { status: 'failed', stale: false });
    write('summary', { status: 'completed', result });
    assert.deepEqual((await card()).summary, { status: 'completed', stale: false });
});
