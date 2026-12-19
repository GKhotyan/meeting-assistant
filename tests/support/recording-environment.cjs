const assert = require('node:assert/strict');
const { once } = require('node:events');
const { closeSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, statSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { spawnMeetingWorker } = require('../../dist/src/worker/launch');
const { ownDirectory, OwnershipError } = require('../../dist/src/infrastructure/storage/ownership');
const { launchZoomBrowser } = require('../../dist/src/worker/browser');
const { recordScreen } = require('../../dist/src/core/recording/writer');
const { ffmpegEnvironment } = require('../../dist/src/infrastructure/recording-environment');
const { createLoginBrowser } = require('../../dist/src/providers/meeting/zoom/login-browser');

const blocked = ['APP_PASSWORD', 'OPENAI_API_KEY', 'DEEPGRAM_API_KEY', 'WEBHOOK_TOKEN', 'UNLISTED_SECRET', 'SCREEN_OCR_PYTHON'];
for (const name of blocked) process.env[name] = 'inert-test-value';
process.env.BOT_UI_LOCALE = 'en-US';

function keys(pid) {
    // Read names only. Failures never print the environment or its values.
    return new Set(readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0')
        .map(entry => entry.split('=', 1)[0]));
}

function expectEnvironment(pid, present, absent = []) {
    const environment = keys(pid);
    for (const name of present) assert.ok(environment.has(name), name + ' missing');
    for (const name of [...blocked, ...absent]) assert.ok(!environment.has(name), name + ' unexpectedly inherited');
}

function child(executable) {
    const task = '/proc/self/task/' + process.pid;
    const children = readFileSync(task + '/children', 'utf8').trim().split(/\s+/);
    const pid = children.find(pid => {
        if (!pid) return false;
        try { return basename(readlinkSync('/proc/' + pid + '/exe')) === executable; }
        catch { return false; }
    });
    assert.ok(pid, executable + ' was not started');
    return pid;
}

(async () => {
    const root = mkdtempSync(join(tmpdir(), 'recording-env-'));
    const previousCoverage = process.env.NODE_V8_COVERAGE;
    process.env.NODE_V8_COVERAGE = join(root, 'coverage');
    const owner = ownDirectory(root);
    const worker = spawnMeetingWorker(root, [owner]);
    closeSync(owner);
    if (previousCoverage === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = previousCoverage;
    try {
        expectEnvironment(worker.pid, ['PATH', 'HOME', 'DISPLAY', 'PULSE_SERVER', 'PLAYWRIGHT_BROWSERS_PATH', 'BOT_UI_LOCALE'], ['NODE_V8_COVERAGE']);
        assert.throws(() => ownDirectory(root), OwnershipError);
        const exit = once(worker, 'exit', { signal: AbortSignal.timeout(10000) });
        worker.send({ type: 'stop' });
        assert.deepEqual(await exit, [0, null]);
        assert.deepEqual(readdirSync(root), ['worker.log']);
        const recordingLock = ownDirectory(root);
        const screen = await recordScreen(root, { env: ffmpegEnvironment(true), storageLocks: [recordingLock] });
        closeSync(recordingLock);
        try {
            assert.throws(() => ownDirectory(root), OwnershipError);
            expectEnvironment(child('ffmpeg'), ['PATH', 'HOME', 'DISPLAY'], ['PULSE_SERVER', 'BOT_UI_LOCALE', 'PLAYWRIGHT_BROWSERS_PATH']);
            const partial = join(root, 'screen.partial.mp4');
            const deadline = Date.now() + 5000;
            while (statSync(partial).size === 0 && Date.now() < deadline) await delay(100);
            assert.ok(statSync(partial).size > 0, 'Screen capture should produce video on the recording display');
        } finally {
            await screen.stop();
        }
        closeSync(ownDirectory(root));
    } finally {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGTERM');
        rmSync(root, { recursive: true, force: true });
    }

    const browser = await launchZoomBrowser();
    try {
        expectEnvironment(child('chrome'), ['PATH', 'HOME', 'DISPLAY', 'PULSE_SERVER'], ['PLAYWRIGHT_BROWSERS_PATH', 'BOT_UI_LOCALE', 'FFMPEG']);
        await browser.page.setContent('<p>Recording browser fixture</p>');
        assert.ok((await browser.page.screenshot()).length > 0);
    } finally {
        await browser.close();
    }

    const login = await createLoginBrowser();
    try {
        expectEnvironment(child('Xvfb'), ['PATH', 'HOME'], ['PULSE_SERVER', 'BOT_UI_LOCALE', 'PLAYWRIGHT_BROWSERS_PATH']);
        expectEnvironment(child('chrome'), ['PATH', 'HOME', 'DISPLAY', 'PULSE_SERVER'], ['PLAYWRIGHT_BROWSERS_PATH', 'BOT_UI_LOCALE', 'FFMPEG']);
        assert.ok((await login.frame()).length > 0);
    } finally {
        await login.close();
    }
    console.log('Recording environment passed for the worker, Chromium, FFmpeg and isolated Zoom login Xvfb.');
})().catch(error => { console.error(error); process.exitCode = 1; });
