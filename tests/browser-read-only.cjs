const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

(async () => {
  const root = mkdtempSync(join(tmpdir(), 'ma-archive-ui-'));
  const dir = join(root, 'recordings/demo');
  mkdirSync(dir, { recursive: true });
  const marker = 'synthetic-url.invalid/r06-secret';
  const damaged = '{"botName":"https://' + marker + '",';
  writeFileSync(join(root, 'settings.json'), damaged);
  const createdAt = '2026-01-01T10:00:00Z';
  writeFileSync(join(dir, 'session.json'), JSON.stringify({
    id: 'demo', meetingName: 'Saved meeting', botName: 'Test', createdAt, status: 'completed', files: [],
  }));
  writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', transcript: {
    model: 'nova-3', language: 'en', diarize: false, audioFile: 'audio.webm', createdAt, text: 'Archived transcript', segments: [],
  } }));
  writeFileSync(join(dir, 'summary.json'), JSON.stringify({ status: 'completed', result: {
    model: 'test', provider: 'openai', createdAt, text: 'Archived summary', prompt: 'Test', transcriptHash: 'old', requests: 1,
  } }));
  const child = spawn(process.execPath, ['dist/src/server/main.js'], {
    env: { PATH: process.env.PATH, DATA_DIR: root, PORT: '0', APP_PASSWORD: 'test-pass' },
  });
  const closed = once(child, 'close');
  let browser;
  try {
    const [line] = await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) }), closed]);
    const port = /listening on port (\d+)/.exec(String(line))?.[1];
    assert.ok(port);
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
    const page = await browser.newPage({ httpCredentials: { username: 'assistant', password: 'test-pass' } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:' + port);
    await page.locator('#archive-warning').filter({ hasText: /Read-only archive.*Invalid JSON in settings.json.*restore/i }).waitFor();
    assert.ok(await page.locator('#record-meeting').isHidden());
    assert.ok(await page.locator('.delete-session').isDisabled());
    await page.getByRole('link', { name: 'Saved meeting', exact: true }).click();
    await page.locator('#meeting-tab-transcription').click();
    await page.locator('#transcript-result').filter({ hasText: 'Archived transcript' }).waitFor();
    assert.ok(await page.locator('#transcription-submit').isHidden());
    await page.locator('#meeting-tab-summary').click();
    await page.locator('#summary-result').filter({ hasText: 'Archived summary' }).waitFor();
    assert.ok(await page.locator('#summary-submit').isHidden());
    assert.ok(await page.locator('#summary-download').isVisible());
    assert.ok(!(await page.locator('body').innerText()).includes(marker));
    assert.deepEqual(errors, []);
    assert.equal(readFileSync(join(root, 'settings.json'), 'utf8'), damaged);
    console.log('Read-only archive passed: authenticated browsing, recovery advice, transcript and summary.');
  } finally {
    await browser?.close();
    child.kill('SIGTERM');
    await closed;
    rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
