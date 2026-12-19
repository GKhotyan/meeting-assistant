import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { chromiumEnvironment, ffmpegEnvironment, meetingWorkerEnvironment, xvfbEnvironment } from '../src/infrastructure/recording-environment';

const system = { PATH: '/usr/bin:/bin', HOME: '/fixture', TMPDIR: '/fixture/tmp', LANG: 'en_US.UTF-8', TZ: 'UTC' };
const display = { DISPLAY: ':99', XAUTHORITY: '/fixture/xauthority' };
const desktop = { XDG_RUNTIME_DIR: '/fixture/runtime', XDG_CACHE_HOME: '/fixture/cache' };
const pulse = { PULSE_SERVER: 'unix:/tmp/pulse.sock', PULSE_COOKIE: '/fixture/pulse-cookie' };
const tools = { FFMPEG: '/fixture/ffmpeg', PLAYWRIGHT_BROWSERS_PATH: 'browsers', BOT_UI_LOCALE: 'en-US' };
const excluded = [
    'APP_PASSWORD', 'OPENAI_API_KEY', 'ZAI_API_KEY', 'DEEPGRAM_API_KEY', 'STT_API_KEY', 'LLM_API_KEY',
    'WEBHOOK_TOKEN', 'WEBHOOK_URL', 'ZOOM_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'UNLISTED_DEPLOYMENT_SETTING',
    'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_V8_COVERAGE', 'LD_PRELOAD', 'HTTPS_PROXY', 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD',
    'SCREEN_OCR_PYTHON', 'WHISPER_SERVER_URL', 'GIGAAM_SERVER_URL', 'STORAGE_ANALYZER_ORIGIN', 'DATA_DIR',
];
const source = { ...system, ...display, ...desktop, ...pulse, ...tools,
    INIT_CWD: '/fixture', ...Object.fromEntries(excluded.map(name => [name, 'inert-test-value'])),
};

test('meeting worker gets the exact recording allowlist and resolves a relative browser cache', () => {
    const expected = { ...system, ...display, ...desktop, ...pulse, ...tools, PLAYWRIGHT_BROWSERS_PATH: '/fixture/browsers' };
    const env = meetingWorkerEnvironment(source);
    assert.deepEqual(Object.keys(env).sort(), Object.keys(expected).sort());
    assert.deepEqual(env, expected);
    assert.deepEqual(meetingWorkerEnvironment({}), {});
    assert.equal(meetingWorkerEnvironment({ PLAYWRIGHT_BROWSERS_PATH: '0' }).PLAYWRIGHT_BROWSERS_PATH, '0');
});

test('recording and login subprocesses get only their respective system variables', () => {
    const browser = { ...system, ...display, ...desktop, ...pulse };
    assert.deepEqual(chromiumEnvironment(undefined, source), browser);
    const { XAUTHORITY, ...withoutAuthority } = browser;
    assert.deepEqual(chromiumEnvironment(':17', source), { ...withoutAuthority, DISPLAY: ':17' });
    assert.deepEqual(xvfbEnvironment(source), system);
    assert.deepEqual(ffmpegEnvironment(false, source), system);
    assert.deepEqual(ffmpegEnvironment(true, source), { ...system, ...display });
});

test('a process and the child it launches cannot inherit private or unrelated variables', () => {
    const probe = `
        const excluded = JSON.parse(process.argv[1]);
        const expected = JSON.parse(process.argv[2]);
        const present = Object.keys(process.env);
        if (excluded.some(name => present.includes(name)) ||
            Object.entries(expected).some(([name, value]) => process.env[name] !== value)) process.exit(1);
    `;
    const args = ['-e', probe, JSON.stringify(excluded), JSON.stringify({ ...system, ...display, ...pulse })];
    const parent = `
        ${probe}
        const {spawnSync} = require('node:child_process');
        const child = spawnSync(process.execPath, JSON.parse(process.argv[3]), { stdio: 'ignore' });
        process.exit(child.status ?? 1);
    `;
    const result = spawnSync(process.execPath, ['-e', parent, ...args.slice(2), JSON.stringify(args)], {
        env: meetingWorkerEnvironment(source), stdio: 'ignore', timeout: 5000,
    });
    assert.equal(result.status, 0, 'Allowed system variables must arrive without any excluded variables');
});
