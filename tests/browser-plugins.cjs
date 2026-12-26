const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { Controller } = require('../dist/src/core/meetings/controller');
const { Scheduler } = require('../dist/src/core/scheduling/schedules');
const { createApp } = require('../dist/src/server/app');
(async () => {
  const root = mkdtempSync(join(tmpdir(), 'ma-browser-plugin-')), dir = join(root, 'recordings', 'fixture-id'); mkdirSync(dir, { recursive: true });
  const session = { id: 'fixture-id', meetingName: 'Architecture fixture', botName: 'Notes', status: 'completed', createdAt: '2026-11-29T00:00:00Z', files: [] };
  writeFileSync(join(dir, 'session.json'), JSON.stringify(session));
  writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', transcript: { audioFileId: 'audio', audioFile: 'audio.webm', language: 'en', diarize: true, model: 'nova-3', createdAt: '2026-11-29', text: 'Three sample words', segments: [{ start: 1, end: 4, text: 'Three sample words', speaker: 0 }] } }));
  const makeServer = () => { const controller=new Controller(root, () => { throw Error('No Zoom joins allowed'); }); return createApp(controller, { publicDir: join(__dirname, '../public'), scheduler:new Scheduler(root,controller) }); };
  let server = makeServer(); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port, url = 'http://127.0.0.1:' + port;
  let browser;
  try {
    browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } }); page.setDefaultTimeout(8000);
    const errors = [], pluginLoads = [], statisticRequests=[]; page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if(request.url().includes('/statistics?'))statisticRequests.push(request.url()); if (request.url().endsWith('/plugins/transcript-statistics.js')) pluginLoads.push(request.url()); });
    await page.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    await page.goto(url + '/#settings'); await page.getByRole('button', { name: 'Enable Transcript Statistics', exact: true }).waitFor();
    assert.equal(pluginLoads.length, 0); assert.equal(await page.getByRole('tab', { name: 'Statistics', exact: true }).count(), 0);
    const statisticsCard = page.locator('#plugin-settings-transcript-statistics');
    const enable = statisticsCard.getByRole('button', { name: 'Enable Transcript Statistics', exact: true });
    const buttonBackground = button => button.evaluate(element => getComputedStyle(element).backgroundColor);
    assert.equal(await buttonBackground(enable), await buttonBackground(page.locator('#record-meeting')));
    assert.equal(await statisticsCard.locator('.plugin-state').textContent(), 'Disabled');

    await enable.click();
    const disable = statisticsCard.getByRole('button', { name: 'Disable Transcript Statistics', exact: true });
    await disable.waitFor(); assert.equal(pluginLoads.length, 0);
    await page.mouse.move(0, 0);
    await page.waitForFunction(() => getComputedStyle(
      document.querySelector('[aria-label="Disable Transcript Statistics"]')).backgroundColor === 'rgb(240, 243, 248)');
    assert.equal(await statisticsCard.locator('.plugin-state').textContent(), 'Enabled');

    await page.getByRole('tab', { name: 'Meetings', exact: true }).click(); await page.getByRole('link', { name: 'Architecture fixture', exact: true }).click();
    await page.getByRole('tab', { name: 'Statistics', exact: true }).click();
    await page.locator('#meeting-panel-transcription').waitFor({ state: 'hidden' });
    await page.getByText('Recognized segment range', { exact: true }).waitFor(); assert.equal(pluginLoads.length, 1);
    assert.match(await page.locator('#meeting-panel-plugin-transcript-statistics-statistics').innerText(), /deepgram/);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const hiddenCount = statisticRequests.length;
    writeFileSync(join(dir,'transcription.json'), JSON.stringify({status:'completed',transcript:{audioFileId:'audio',audioFile:'audio.webm',language:'en',diarize:false,model:'nova-3',createdAt:'2026-11-30',text:'Four newly saved words',segments:[{start:2,end:6,text:'Four newly saved words'}]}}));
    await page.waitForTimeout(2300);
    assert.equal(statisticRequests.length, hiddenCount, 'Statistics must pause polling while hidden');
    const resumed = page.waitForRequest(req => req.url().includes('/statistics?'), { timeout: 1000 });
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await resumed;
    await page.waitForFunction(()=>document.querySelector('#meeting-panel-plugin-transcript-statistics-statistics dd')?.textContent==='4');
    await page.reload(); await page.getByText('Recognized segment range', { exact: true }).waitFor();
    await page.request.put(url + '/api/plugins/transcript-statistics/enabled', { data: { enabled: false } }); await page.evaluate(() => PluginUI.refresh());
    await page.waitForFunction(() => location.hash.endsWith('/recording'));
    assert.equal(await page.getByRole('tab', { name: 'Statistics', exact: true }).count(), 0);
    assert.equal(await page.getByRole('tab', { name: 'Recording', exact: true }).getAttribute('aria-selected'), 'true');
    const stoppedAt=statisticRequests.length;await page.waitForTimeout(2200);assert.equal(statisticRequests.length,stoppedAt);
    for (const name of ['Transcription', 'Summary', 'Recording']) await page.getByRole('tab', { name, exact: true }).click();
    await page.getByRole('tab', { name: 'Schedule', exact: true }).click(); await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Enable Transcript Statistics', exact: true }).click(); await page.getByRole('button', { name: 'Disable Transcript Statistics', exact: true }).waitFor();
    await new Promise(r => server.close(r)); server = makeServer(); await new Promise(r => server.listen(port, '127.0.0.1', r));
    await page.reload(); await page.getByRole('tab', { name: 'Settings', exact: true }).click(); await page.getByRole('button', { name: 'Disable Transcript Statistics', exact: true }).waitFor();
    await page.locator('#panel-settings > section').first().screenshot({path:'/tmp/ma-plugins-catalog.png'});
    await page.goto(url + '/#meeting/fixture-id/plugin-transcript-statistics-statistics'); await page.getByText('Recognized segment range', { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await page.locator('.meeting-tabs button').evaluateAll(buttons=>buttons.every(button=>button.scrollWidth<=button.clientWidth)), 'Meeting tab labels must fit their buttons');
    await page.screenshot({ path: '/tmp/ma-plugins-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1050 }); await page.screenshot({ path: '/tmp/ma-plugins-desktop.png', fullPage: true });
    assert.deepEqual(errors, []); console.log('Plugin browser smoke passed: lazy load, toggle, fallback, reload, restart, base tabs, mobile and CSP.');
  } finally { await browser?.close(); await new Promise(r => server.close(r)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
