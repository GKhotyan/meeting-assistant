const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
require('tsx/cjs');
const { Controller } = require('../src/core/meetings/controller');
const { createApp } = require('../src/server/app');
const { AudioWriter } = require('../src/core/recording/writer');

(async () => {
  const root = mkdtempSync(join(tmpdir(), 'storage-browser-'));
  const directory = join(root, 'recordings', 'fixture');
  mkdirSync(directory, { recursive: true });
  const session = {
    id: 'fixture', meetingName: 'Storage test meeting', botName: 'Assistant', status: 'completed',
    createdAt: '2021-01-01T00:00:00Z', endedAt: '2021-01-01T01:00:00Z',
    files: [
      { id: 'video', kind: 'screen', name: 'screen.mp4', status: 'ready', startedAtMs: 1, bytes: 5 },
      { id: 'audio', kind: 'audio', name: 'audio.webm', status: 'ready', startedAtMs: 1, bytes: 5 },
    ],
  };
  writeFileSync(join(directory, 'session.json'), JSON.stringify(session));
  for (const file of session.files) writeFileSync(join(directory, file.name), 'media');
  const legacy = join(root, 'recordings', 'legacy');
  mkdirSync(legacy);
  writeFileSync(join(legacy, 'session.json'), JSON.stringify({ ...session, id:'legacy', meetingName:'Unknown end',
    status:'interrupted', endedAt:undefined, files:[] }));
  writeFileSync(join(legacy, 'screenshot-000003-1767302400000.jpg'), 'frame');
  const recovery = join(root, 'recordings', 'recovery');
  mkdirSync(recovery);
  const writer = new AudioWriter(recovery, { sessionId: 'recovery' });
  writer.append(0, execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '0.2', '-c:a', 'libopus', '-f', 'webm', 'pipe:1']));
  const chunk = join(recovery, 'audio-parts', '000000.webm');
  const file = await writer.finalize();
  writeFileSync(join(recovery, 'session.json'), JSON.stringify({ ...session, id: 'recovery', meetingName: 'Recovery fixture',
    endedAt: new Date().toISOString(), files: [file] }));
  const controller = new Controller(root, () => { throw Error('Unexpected worker'); });
  const server = createApp(controller, { publicDir: join(__dirname, '../public') });
  let browser;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let measurements = 0;
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/settings/storage/usage') measurements++; });
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    await page.getByRole('link', { name: 'Storage', exact: true }).click();
    await page.getByText('Automatic cleanup is off.').waitFor();
    const dialog = page.getByRole('dialog');
    assert.equal(measurements, 0);
    await page.getByRole('button', { name: 'Check disk usage' }).click();
    await page.getByText('Recordings filesystem capacity', { exact: true }).waitFor();
    await page.getByText('Plugin results', { exact: true }).waitFor();
    assert.equal(measurements, 1);
    await page.getByRole('button', { name: 'Preview recovery cleanup' }).click();
    await dialog.getByText('Recovery fixture', { exact: false }).waitFor();
    assert.match(await dialog.innerText(), /1 file in 1 meeting.*potentially freed/);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert(existsSync(chunk));
    await page.getByRole('button', { name: 'Preview recovery cleanup' }).click();
    await dialog.getByRole('button', { name: 'Delete 1 file' }).click();
    await page.locator('#storage-recovery-feedback').getByText(/1 file deleted/).waitFor();
    assert(!existsSync(chunk));
    assert(existsSync(join(recovery, 'audio.webm')));
    assert.equal(measurements, 1);
    await page.getByRole('button', { name: 'Preview cleanup' }).click();
    await dialog.getByText('Storage test meeting', { exact: false }).waitFor();
    await dialog.getByText('1 audio file kept because no usable transcript is available').waitFor();
    assert.match(await dialog.innerText(), /manual review.*Unknown end.*legacy/i);
    await page.screenshot({ path: '/tmp/ma-storage-preview.png', fullPage: true });
    assert(existsSync(join(directory, 'screen.mp4')));
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert(existsSync(join(directory, 'screen.mp4')));
    await page.getByRole('button', { name: 'Preview cleanup' }).click();
    await dialog.getByRole('button', { name: 'Delete 1 file' }).click();
    await page.getByText('1 file deleted · 5 B freed.').waitFor();
    assert(!existsSync(join(directory, 'screen.mp4')));
    assert(existsSync(join(directory, 'audio.webm')));
    await page.getByRole('checkbox', { name: 'Enable daily cleanup' }).check();
    await page.getByLabel('Keep media for (days)').fill('60');
    await page.getByRole('button', { name: 'Save settings', exact: true }).click();
    await dialog.getByRole('button', { name: 'Save automatic cleanup' }).click();
    await page.getByText('Settings saved.').waitFor();
    await page.reload();
    await page.getByText(/Next cleanup/).waitFor();
    assert.equal(await page.getByLabel('Keep media for (days)').inputValue(), '60');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: '/tmp/ma-storage-mobile.png', fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.getByRole('checkbox', { name: 'Enable daily cleanup' }).uncheck();
    await page.getByRole('button', { name: 'Save settings', exact: true }).click();
    await page.getByText('Automatic cleanup is off.').waitFor();
    assert.deepEqual(errors, []);
    console.log('STORAGE_UI_PASS: on-demand measurement, recovery and media previews, cancellation, verified deletion, automatic settings, mobile layout');
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
