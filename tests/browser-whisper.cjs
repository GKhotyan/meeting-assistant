/* Live application routes and composition; only the external engines are substituted in CI. */
require('tsx/cjs');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { Controller } = require('../src/core/meetings/controller.ts');
const { Scheduler } = require('../src/core/scheduling/schedules.ts');
const { createApp } = require('../src/server/app.ts');

const phrases = ['Сегодня утром мы открыли окно.', 'Через минуту зазвонил телефон.'];
const id = 'whisper-demo';
const title = 'Russian audio sample';
const fixtureText = phrases.join(' ') + ' Конец записи.';
const testSummary = 'Проверка русского транскрипта завершена.';

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return 'http://127.0.0.1:' + server.address().port;
}

function fixtureEngine() {
  const uploads = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/health') return res.end(JSON.stringify({ status: 'ok' }));
    if (req.method !== 'POST' || req.url !== '/inference') {
      res.writeHead(404);
      return res.end('{}');
    }
    try {
      const request = new Request('http://localhost/inference', {
        method: 'POST', headers: req.headers, body: req, duplex: 'half',
      });
      const form = await request.formData();
      const audio = form.get('file');
      uploads.push({
        language: form.get('language'), format: form.get('response_format'),
        splitOnWord: form.get('split_on_word'), noContext: form.get('no_context'),
        bytes: Buffer.from(await audio.arrayBuffer()),
      });
      const segments = [
        { start: 0, end: 1.88, text: ' ' + phrases[0], tokens: [1] },
        { start: 1.88, end: 6.74, text: ' ' + phrases[1], tokens: [2] },
        { start: 6.74, end: 6.87, text: ' Ко', tokens: [3] },
        { start: 6.87, end: uploads.length === 1 ? 6.99 : 8, text: 'нец записи.', tokens: [4] },
      ];
      res.end(JSON.stringify({ language: 'russian', text: segments.map(segment => segment.text + '\n').join(''), segments }));
    } catch {
      res.writeHead(400);
      res.end('{}');
    }
  });
  return { server, uploads };
}

function prepareMeeting(root, source) {
  const dir = join(root, 'recordings', id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'sample.webm');
  if (source) copyFileSync(source, file);
  else execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=7', '-c:a', 'libopus', file]);
  writeFileSync(join(dir, 'session.json'), JSON.stringify({
    id, meetingName: title, botName: 'Notes', status: 'completed', createdAt: '2026-11-30T09:00:00Z',
    files: [{ id: 'audio', name: 'sample.webm', kind: 'audio', status: 'ready', bytes: statSync(file).size }],
  }));
  return dir;
}

async function main() {
  const args = process.argv.slice(2);
  const real = args[0] === '--real';
  assert.ok(!args.length || (real && [3, 4].includes(args.length) && (!args[3] || args[3] === '--keep-open')),
    'Usage: node tests/browser-whisper.cjs [--real http://127.0.0.1:18178 /path/to/sample.webm [--keep-open]]');
  const root = mkdtempSync(join(tmpdir(), 'meeting-whisper-'));
  const engine = fixtureEngine();
  let app, browser;
  try {
    const dir = prepareMeeting(root, real && args[2]);
    const whisperOrigin = real ? new URL(args[1]).origin : await listen(engine.server);
    const messages = [];
    const controller = new Controller(root, () => { throw Error('Unexpected recording worker'); });
    app = createApp(controller, {
      whisperOrigin: real ? args[1] : undefined, publicDir: join(__dirname, '../public'), scheduler: new Scheduler(root, controller),
      deepgramFetch: () => { throw Error('Unexpected Deepgram call'); },
      aiFetch: async (_url, options) => {
        messages.push(...JSON.parse(options.body).messages.filter(item => item.role === 'user'));
        return Response.json({ choices: [{ message: { content: testSummary }, finish_reason: 'stop' }] });
      },
    });
    const base = await listen(app);
    const path = '/api/sessions/' + id;
    const endpoint = base + path;
    const request = (url, method, value) => fetch(url, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
    });
    const get = async url => {
      const response = await fetch(url);
      assert.equal(response.status, 200, url);
      return response.json();
    };
    assert.equal((await get(base + '/api/settings/deepgram')).configured, false);
    const settings = base + '/api/settings/whisper';
    const configured = async () => (await get(base + '/api/providers')).stt.find(provider => provider.id === 'whisper').configured;
    const defaults = await get(settings);
    assert.deepEqual([defaults.address, defaults.source, defaults.language], [real ? whisperOrigin : '', real ? 'environment' : null, 'ru']);
    assert.equal(defaults.languages.length, 101);
    assert.equal(await configured(), real);
    const check = await request(settings + '/check', 'POST', {});
    assert.equal(check.status, 200);
    assert.equal((await check.json()).ready, real);
    for (const address of ['file:///tmp/whisper', 'http://user:secret@example.invalid', whisperOrigin + '/health']) {
      assert.equal((await request(settings, 'PUT', { address })).status, 400);
      assert.equal((await request(settings + '/check', 'POST', { address })).status, 400);
    }
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(base);
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    await page.getByRole('link', { name: 'Transcription models', exact: true }).click();
    const card = page.getByRole('form', { name: 'Whisper (local)', exact: true });
    const address = card.getByLabel('Whisper server URL');
    const language = card.getByLabel('Transcription language');
    await card.getByRole('button', { name: 'Use Docker Desktop address' }).click();
    assert.equal(await address.inputValue(), 'http://host.docker.internal:18178');
    assert.equal(await address.getAttribute('aria-describedby'), 'whisper-help');
    await address.fill('http://127.0.0.1:18178');
    await card.locator('#whisper-loopback').waitFor();
    assert.equal(await address.getAttribute('aria-describedby'), 'whisper-help whisper-loopback');
    await address.fill(whisperOrigin);
    await card.getByRole('button', { name: 'Check connection' }).click();
    await card.getByText('Local Whisper is ready.', { exact: true }).waitFor();
    assert.equal(await configured(), real, 'Checking the draft must not save it');
    if (!real) await language.selectOption({ label: 'Auto-detect' });
    await card.getByRole('button', { name: 'Save settings' }).click();
    await card.getByText('Whisper settings saved.', { exact: true }).waitFor();
    const requestedLanguage = real ? 'ru' : 'auto';
    assert.deepEqual(await get(settings), { ...defaults, address: whisperOrigin, source: 'saved', language: requestedLanguage });
    assert.equal(await configured(), true);
    await page.reload();
    await card.getByText('Using the saved address.', { exact: true }).waitFor();
    assert.equal(await language.inputValue(), requestedLanguage);
    await card.getByRole('button', { name: 'Reset address' }).click();
    await card.getByText('Address reset.', { exact: true }).waitFor();
    assert.deepEqual(await get(settings), { ...defaults, language: requestedLanguage });
    await address.fill(whisperOrigin);
    await card.getByRole('button', { name: 'Save settings' }).click();
    await card.getByText('Whisper settings saved.', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'Meetings', exact: true }).click();
    await page.getByRole('link', { name: title, exact: true }).click();
    await page.getByRole('tab', { name: 'Transcription', exact: true }).click();
    await page.locator('#transcription-provider').selectOption({ label: 'Whisper (local)' });
    assert.equal(await page.locator('#transcription-configuration').textContent(), 'Language: ' + (real ? 'Russian' : 'Auto-detect'));
    assert.equal(await page.locator('#transcription-language, #transcription-diarize').count(), 0);
    const accepted = page.waitForResponse(res => res.url() === endpoint + '/transcription' && res.request().method() === 'POST');
    await page.locator('#transcription-submit').click();
    const response = await accepted;
    assert.equal(response.status(), 202);
    assert.equal(response.request().postDataJSON().provider, 'whisper');
    await page.locator('.transcript-segment').nth(1).waitFor({ timeout: 90000 });
    const state = await get(endpoint + '/transcription');
    assert.equal(state.status, 'completed');
    const saved = JSON.parse(readFileSync(join(dir, 'transcription.json'), 'utf8')).transcript;
    assert.deepEqual(state.transcript, saved);
    assert.equal(saved.provider, 'whisper');
    assert.equal(saved.model, 'large-v3-turbo');
    assert.equal(saved.modelSource, 'configuration');
    assert.equal(saved.language, requestedLanguage);
    assert.equal(saved.detectedLanguage, real ? undefined : 'ru');
    assert.equal(saved.diarize, false);
    assert.equal(saved.text.trim().replace(/\s+/g, ' '), real ? phrases.join(' ') : fixtureText);
    assert.deepEqual(saved.segments.map(s => s.text.trim()), real ? phrases : [...phrases, 'Ко', 'нец записи.']);
    assert.ok(Math.abs(saved.segments[1].start - 1.88) < 0.01);
    assert.ok(saved.segments.every(s => s.speaker === undefined));
    await page.waitForFunction(() => document.querySelector('#meeting-audio').readyState >= 1);
    await page.evaluate(() => {
      const audio = document.querySelector('#meeting-audio');
      audio.addEventListener('seeked', () => { window.observedSeek = audio.currentTime; }, { once: true });
    });
    await page.locator('.transcript-segment button').nth(1).click();
    const position = await (await page.waitForFunction(() => window.observedSeek)).jsonValue();
    assert.ok(Math.abs(position - 1.88) < 0.1, 'Second segment seek position: ' + position);
    await page.reload();
    await page.locator('.transcript-segment').nth(1).waitFor();
    assert.equal(await page.locator('#transcription-provider').inputValue(), 'whisper');
    const result = page.locator('#transcript-result');
    assert.ok((await result.innerText()).includes('large-v3-turbo'));
    if (!real) assert.match(await result.innerText(), /Language: Auto-detect \(detected: Russian\)/);
    await result.locator('details summary').click();
    assert.ok((await result.locator('details').innerText()).replace(/\s+/g, ' ').includes(saved.text.trim().replace(/\s+/g, ' ')));

    if (!real) {
      assert.equal(engine.uploads.length, 1);
      const [{ language, format, bytes, splitOnWord, noContext }] = engine.uploads;
      assert.equal(language, 'auto');
      assert.equal(format, 'verbose_json');
      assert.equal(splitOnWord, 'true');
      assert.equal(noContext, 'true');
      assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', 'pipe:0'], { input: bytes }));
      assert.equal(probe.streams.length, 1);
      const [stream] = probe.streams;
      assert.deepEqual([stream.codec_name, stream.sample_rate, stream.channels], ['pcm_s16le', '16000', 1]);
    }
    assert.equal((await request(base + '/api/settings/ai', 'PUT', {
      provider: 'openai', model: 'gpt-4.1', apiKey: 'isolated-test-key',
    })).status, 200);
    assert.equal((await request(endpoint + '/summary', 'POST', { formVersion: (await get(endpoint + '/summary')).formVersion })).status, 202);
    await page.waitForFunction(async url => {
      const state = await (await fetch(url)).json();
      return state.status !== 'processing';
    }, endpoint + '/summary');
    assert.equal((await get(endpoint + '/summary')).result.text, testSummary);
    assert.equal(messages.length, 1);
    assert.ok(messages[0].content.includes(saved.text), 'Complete saved transcript must reach the LLM');
    if (!real) {
      const oldVersion = state.destinations.find(item => item.provider === 'whisper').formVersion;
      assert.equal((await request(settings, 'PUT', { language: 'en' })).status, 200);
      const submission = { provider: 'whisper', audioFileId: 'audio', formVersion: oldVersion };
      assert.equal((await request(endpoint + '/transcription', 'POST', submission)).status, 409);
      const form = await get(endpoint + '/transcription');
      submission.formVersion = form.destinations.find(item => item.provider === 'whisper').formVersion;
      assert.equal((await request(endpoint + '/transcription', 'POST', { ...submission, language: 'ru', diarize: true })).status, 202);
      await page.locator('#transcription-status').filter({ hasText: 'invalid segment timing' }).waitFor();
      const failed = await get(endpoint + '/transcription');
      assert.equal(failed.status, 'failed');
      assert.match(failed.error, /invalid segment timing/i);
      assert.deepEqual(failed.transcript, saved);
      assert.equal(engine.uploads.length, 2);
      assert.equal(engine.uploads[1].language, 'en');
      assert.deepEqual(engine.uploads.map(upload => [upload.splitOnWord, upload.noContext]), [['true', 'true'], ['true', 'true']]);
    }
    console.log('WHISPER_BROWSER_PASS', JSON.stringify({
      engine: real ? 'whisper.cpp' : 'fixture HTTP server', text: saved.text, segments: saved.segments,
      model: saved.model, modelSource: saved.modelSource, seek: position, summaryTransport: 'fixture',
    }));
    if (args[3] === '--keep-open') {
      await browser.close();
      console.log('Open ' + base + '/#meeting/' + id + '/transcription (Ctrl-C to close)');
      await new Promise(resolve => {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
      });
    }
  } finally {
    await browser?.close();
    for (const server of [app, engine.server]) {
      if (server?.listening) await new Promise(resolve => server.close(resolve));
    }
    rmSync(root, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
