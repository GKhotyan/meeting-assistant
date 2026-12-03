import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ScopedStore } from '../../src/infrastructure/storage/scoped-store';
import type { PluginContext } from '../../src/plugin-sdk';
import { createScreenOcrIssueKeysV1 } from '../../src/plugins/screen-ocr';
import { createJiraTimeline } from '../../src/plugins/screen-ocr/scenarios/jira-issue-timeline/backend';

test('Screen OCR v1 reads existing reports without rewriting them', t => {
    const root = mkdtempSync(join(tmpdir(), 'ma-ocr-legacy-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = join(root, 'plugins', 'screen-ocr');
    mkdirSync(directory, { recursive: true });
    // Filename from the old storage layout for "legacy-meeting".
    const file = join(directory, 'jira-e360470fe5389ea8386ab7dd9862741198b426d39a0f6369c8116fb01c83f8d8.json');
    const legacy = '{"issueKeys":["ABC-123","bad-key","ABC-123"],"intervals":[{"issueKey":"ABC-123","startMs":1000,"endMs":6000}]}\n';
    writeFileSync(file, legacy);

    const reader = createScreenOcrIssueKeysV1(new ScopedStore(root));
    assert.equal(reader.version, 1);
    assert.deepEqual(reader.read('legacy-meeting'), ['ABC-123']);
    assert.deepEqual(reader.read('missing-meeting'), []);
    assert.equal(readFileSync(file, 'utf8'), legacy);
});

function createOcrFixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), 'ma-ocr-report-'));
    const engine = join(root, 'fixture-engine');
    const output = join(root, 'output.json');
    const timeline = createJiraTimeline();
    const previousEngine = process.env.SCREEN_OCR_PYTHON;
    t.after(async () => {
        await timeline.stop();
        if (previousEngine === undefined) delete process.env.SCREEN_OCR_PYTHON;
        else process.env.SCREEN_OCR_PYTHON = previousEngine;
        rmSync(root, { recursive: true, force: true });
    });
    writeFileSync(engine, `#!/usr/bin/env node
if (process.argv.at(-1) !== '--check') process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(output)}));
`, { mode: 0o700 });
    process.env.SCREEN_OCR_PYTHON = engine;

    const files = new ScopedStore(root);
    const reader = createScreenOcrIssueKeysV1(files);
    const context: PluginContext = {
        storage: {
            read: key => files.read(['plugins', 'screen-ocr', key + '.json']),
            write: (key, value) => files.write(['plugins', 'screen-ocr', key + '.json'], value),
        },
        screenshots: { list: () => [{ name: 'shot.jpg', open: () => Readable.from(['fixture']), readSidecar: () => undefined }] },
        meetings: { get: () => undefined },
        transcripts: { get: () => undefined },
        summaries: { get: () => undefined },
        settings: { get: () => ({}) },
        log: () => {},
    };
    async function run(meetingId: string, value: unknown) {
        writeFileSync(output, JSON.stringify(value));
        const signal = AbortSignal.timeout(5000);
        assert.equal((await timeline.start(context, meetingId, signal)).status, 'running');
        while (true) {
            const state = await timeline.status(context, meetingId, signal);
            if (state.status !== 'running') return state;
            await delay(10, undefined, { signal });
        }
    }

    return { run, reader };
}

const empty = { issueKeys: [], intervals: [], firstCaptureMs: 1000, timingNote: 'Test interval.' };
const interval = { issueKey: 'ABC-123', startMs: 1000, endMs: 6000, endEstimated: false };
const report = { ...empty, issueKeys: ['ABC-123'], intervals: [interval] };

test('invalid OCR output preserves the previous report and Jira keys, while a valid empty report replaces them', async t => {
    const { run, reader } = createOcrFixture(t);
    const saved = await run('meeting', report);
    assert.equal(saved.status, 'idle');
    assert.deepEqual(saved.result, report);
    assert.deepEqual(reader.read('meeting'), ['ABC-123']);

    const failed = await run('meeting', {});
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'invalid-report');
    assert.deepEqual(failed.result, report);
    assert.deepEqual(reader.read('meeting'), ['ABC-123']);

    const firstRunFailed = await run('new-meeting', {});
    assert.equal(firstRunFailed.status, 'failed');
    assert.equal(firstRunFailed.result, undefined);
    assert.deepEqual(reader.read('new-meeting'), []);

    const singleFrame = { ...report, intervals: [{ ...interval, endMs: interval.startMs }] };
    const accepted = await run('meeting', singleFrame);
    assert.equal(accepted.status, 'idle');
    assert.deepEqual(accepted.result, singleFrame);
    assert.deepEqual(reader.read('meeting'), ['ABC-123']);

    const replaced = await run('meeting', empty);
    assert.equal(replaced.status, 'idle');
    assert.deepEqual(replaced.result, empty);
    assert.deepEqual(reader.read('meeting'), []);
});

for (const [description, replacement] of [
    ['an invalid key in issueKeys', { ...report, issueKeys: ['bad-key'] }],
    ['an invalid key in an interval', { ...report, intervals: [{ ...interval, issueKey: 'bad-key' }] }],
    ['a reversed interval', { ...report, intervals: [{ ...interval, startMs: 5000, endMs: 2000 }] }],
    ['an interval before the first capture', { ...report, intervals: [{ ...interval, startMs: 900 }] }],
] as const) {
    test(`OCR rejects ${description} and preserves the saved report and Jira keys`, async t => {
        const { run, reader } = createOcrFixture(t);
        const saved = await run('meeting', report);
        assert.equal(saved.status, 'idle');
        assert.deepEqual(saved.result, report);
        assert.deepEqual(reader.read('meeting'), ['ABC-123']);

        const failed = await run('meeting', replacement);
        assert.equal(failed.status, 'failed');
        assert.equal(failed.error, 'invalid-report');
        assert.deepEqual(failed.result, report);
        assert.deepEqual(reader.read('meeting'), ['ABC-123']);
    });
}
