const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { buildSync } = require('esbuild');
const { Controller } = require('../dist/src/core/meetings/controller');
const { Scheduler } = require('../dist/src/core/scheduling/schedules');
const { createApp } = require('../dist/src/server/app');

async function run() {
  const root = mkdtempSync(join(tmpdir(), 'ma-browser-ocr-'));
  const previousEngine = process.env.SCREEN_OCR_PYTHON;
  const realFrame = process.env.SCREEN_OCR_REAL_FRAME;
  delete process.env.SCREEN_OCR_PYTHON;
  let server, browser, port = 0;
  const close = () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
  try {
    mkdirSync(join(root, 'settings'));
    writeFileSync(join(root, 'settings/plugins.json'), JSON.stringify({
      version: 1, plugins: { 'transcript-statistics': { enabled: true, settings: {} } },
    }));
    const screenshot = { id: 'screenshot-000000', name: 'shot.jpg', kind: 'screenshot', status: 'ready', bytes: 4, startedAtMs: 1795996800000 };
    for (const [id, meetingName, recordingMode, files] of [
      ['with-frames', 'Saved frames', 'screenshots', [screenshot]],
      ['empty-frames', 'Zero frames', 'screenshots', []],
      ['audio-only', 'Audio only fixture', 'audio', []],
    ]) {
      const dir = join(root, 'recordings', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'session.json'), JSON.stringify({
        id, meetingName, recordingMode, botName: 'Notes', status: 'completed', createdAt: '2026-11-30T00:00:00Z', files,
      }));
      if (files.length) {
        writeFileSync(join(dir, screenshot.name), realFrame ? readFileSync(realFrame) : Buffer.from([255, 216, 255, 217]));
        writeFileSync(join(dir, screenshot.name + '.json'), JSON.stringify({
          screenshot: screenshot.name, capturedAtMs: screenshot.startedAtMs,
        }));
        writeFileSync(join(dir, 'unlisted.jpg'), 'not a recording frame');
      }
    }
    const start = async () => {
      const controller = new Controller(root, () => { throw Error('No Zoom joins allowed'); });
      server = createApp(controller, { publicDir: join(__dirname, '../public'), scheduler: new Scheduler(root, controller) });
      await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
      port = server.address().port;
    };
    await start();
    const url = 'http://127.0.0.1:' + port;
    browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL });
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const errors = [], downloads = [], bundleLoads = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.includes('/files/')) downloads.push(path);
      if (path === '/plugins/screen-ocr.js') bundleLoads.push(path);
    });
    const pluginApi = url + '/api/plugins/screen-ocr';
    const getPlugin = async () => {
      const response = await page.request.get(pluginApi);
      assert.equal(response.status(), 200);
      return response.json();
    };
    const tab = page.getByRole('tab', { name: 'OCR', exact: true });
    const scenario = page.getByRole('combobox', { name: 'Scenario', exact: true });
    const ocrLink = id => '#meeting/' + id + '/plugin-screen-ocr-ocr';
    const selectedRecording = id => page.waitForFunction(
      id => location.hash === '#meeting/' + id + '/recording' &&
        document.querySelector('#meeting-tab-recording').getAttribute('aria-selected') === 'true', id);
    const openFromList = async name => {
      await page.getByRole('tab', { name: 'Meetings', exact: true }).click();
      await page.getByRole('link', { name, exact: true }).click();
      await page.getByRole('heading', { name, exact: true }).waitFor();
    };
    assert.deepEqual((await (await page.request.get(url + '/api/sessions/with-frames')).json()).files, [screenshot]);
    const initial = await getPlugin();
    assert.equal(initial.enabled, false);
    assert.deepEqual(initial.uiContributions, []);
    await page.goto(url + '/' + ocrLink('with-frames'));
    await selectedRecording('with-frames');
    assert.equal(await tab.count(), 0);
    await page.getByRole('tab', { name: 'Statistics', exact: true }).waitFor();

    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Enable Screen OCR', exact: true }).click();
    await page.getByRole('button', { name: 'Disable Screen OCR', exact: true }).waitFor();
    assert.equal((await getPlugin()).status, 'active');
    await openFromList('Saved frames');
    await tab.waitFor();
    assert.equal(bundleLoads.length, 0);
    await tab.click();
    await scenario.waitFor();
    assert.equal(await scenario.inputValue(), 'jira-issue-timeline');
    await page.getByRole('option', { name: 'Jira issue timeline', exact: true }).waitFor({ state: 'attached' });
    await page.getByText(/issue title.*address bar.*timestamps/).waitFor();
    await page.getByText(/OCR engine unavailable/).waitFor();
    const run = page.getByRole('button', { name: 'Run analysis', exact: true });
    assert.ok(await run.isDisabled());
    const instructions = await page.getByRole('link', { name: 'Switch to the OCR image' }).getAttribute('href');
    assert.match(await (await page.request.get(url + instructions)).text(), /compose\.ocr\.yaml/);
    const timeline = pluginApi + '/jira-issue-timeline';
    const query = '?meetingId=with-frames';
    const runUrl = timeline + '-run' + query;
    const requestRun = data => page.request.post(runUrl, { data });
    assert.equal((await (await requestRun({})).json()).engineAvailable, false);
    assert.deepEqual(await scenario.locator('option').allTextContents(), ['Jira issue timeline']);

    for (const [id, name] of [['empty-frames', 'Zero frames'], ['audio-only', 'Audio only fixture']]) {
      await openFromList(name);
      assert.equal(await tab.count(), 0);
      await page.goto(url + '/' + ocrLink(id));
      await selectedRecording(id);
      await page.reload();
      await selectedRecording(id);
      assert.equal(await tab.count(), 0);
    }

    // Keep the real metadata response pending while the catalog loads on a deep link.
    for (const id of ['empty-frames', 'with-frames']) {
      let releaseMetadata;
      const metadataGate = new Promise(resolve => { releaseMetadata = resolve; });
      const metadataUrl = url + '/api/sessions/' + id;
      const trace = message => console.log('[OCR metadata]', Math.round(performance.now()), id, message);
      await page.route(metadataUrl, async route => {
        const response = await route.fetch();
        trace('held response HTTP ' + response.status());
        await metadataGate;
        await route.fulfill({ response });
        trace('fulfilled metadata');
      }, { times: 1 });
      try {
        await page.goto(url + '/?fixture=' + id + ocrLink(id), { waitUntil: 'commit' });
        await page.waitForFunction(() => window.PluginUI?.isReady());
        trace('catalog ready');
        assert.equal(new URL(page.url()).hash, ocrLink(id));
        assert.equal(await tab.count(), 0);
      } finally {
        trace('releasing metadata gate');
        releaseMetadata();
      }
      if (id === 'empty-frames') await selectedRecording(id);
      else await scenario.waitFor();
    }
    await page.reload();
    await scenario.waitFor();

    if (realFrame && previousEngine) {
      process.env.SCREEN_OCR_PYTHON = previousEngine;
      await close();
      await start();
      await page.reload();
      await page.getByText('Ready to analyze.', { exact: true }).waitFor();
      await run.click();
      await page.getByText('Analysis complete.', { exact: true }).waitFor({ timeout: 30000 });
      assert.deepEqual((await (await page.request.get(timeline + query)).json()).result.issueKeys, ['HRM-1401']);
      // The synthetic engine checks replacement of the prior real report.
    }

    const engine = join(root, 'fixture-engine');
    const log = join(root, 'engine-runs');
    const delay = join(root, 'delay-engine');
    const completed = join(root, 'engine-completed');
    const invalid = join(root, 'invalid-report');
    writeFileSync(engine, `#!/usr/bin/env node
      const fs = require('node:fs');
      const path = require('node:path');
      const input = process.argv.at(-1);
      if (input === '--check') process.exit(0);
      if (fs.readdirSync(input).sort().join(',') !== 'shot.jpg,shot.jpg.json') process.exit(1);
      const meta = JSON.parse(fs.readFileSync(path.join(input, 'shot.jpg.json')));
      fs.appendFileSync(${JSON.stringify(log)}, 'run\\n');
      if (fs.existsSync(${JSON.stringify(delay)})) console.error('progress 1/1');
      setTimeout(() => {
        fs.appendFileSync(${JSON.stringify(completed)}, 'done\\n');
        if (fs.existsSync(${JSON.stringify(invalid)})) {
          console.log('{}');
          return;
        }
        console.log(JSON.stringify({ issueKeys: ['ABC-123'], firstCaptureMs: meta.capturedAtMs, timingNote: 'Test interval.',
          intervals: [{ issueKey: 'ABC-123', startMs: meta.capturedAtMs, endMs: meta.capturedAtMs + 5000, endEstimated: false }] }));
      }, fs.existsSync(${JSON.stringify(delay)}) ? 5000 : 50);
    `, { mode: 0o700 });
    process.env.SCREEN_OCR_PYTHON = engine;
    await close();
    await start();
    await page.reload();
    await scenario.waitFor();
    assert.equal((await getPlugin()).enabled, true);
    await page.getByText(realFrame && previousEngine ? 'Analysis complete.' : 'Ready to analyze.', { exact: true }).waitFor();
    assert.equal(existsSync(log), false, 'Opening the tab must not run analysis');
    assert.equal((await requestRun({ files: ['other.jpg'] })).status(), 400);
    assert.equal((await page.request.get(runUrl)).status(), 405);
    assert.equal((await page.request.post(runUrl, { data: {}, headers: { Origin: 'https://other.invalid' } })).status(), 403);
    await Promise.all([page.waitForResponse(response => response.url() === runUrl && response.request().method() === 'POST'), run.click()]);
    await page.getByText('Analyzing screenshots… 0 / 1', { exact: true }).waitFor();
    await page.getByText('Analysis complete.', { exact: true }).waitFor();
    await page.getByText('ABC-123 · 0:00–0:05', { exact: true }).waitFor();
    assert.deepEqual((await (await page.request.get(timeline + query)).json()).result.issueKeys, ['ABC-123']);
    await Promise.all([page.waitForResponse(response => response.url() === runUrl && response.request().method() === 'POST'), run.click()]);
    await page.getByText('Analyzing screenshots… 0 / 1', { exact: true }).waitFor();
    await page.getByText('Analysis complete.', { exact: true }).waitFor();
    assert.equal(readFileSync(log, 'utf8'), 'run\nrun\n');
    writeFileSync(invalid, '');
    await run.click();
    await page.getByRole('status').filter({ hasText: 'The OCR engine returned an invalid report.' }).waitFor();
    await page.getByText('ABC-123 · 0:00–0:05', { exact: true }).waitFor();
    rmSync(invalid);
    writeFileSync(delay, '');
    const started = await (await requestRun({})).json();
    assert.equal(started.status, 'running');
    assert.deepEqual(started.progress, { processed: 0, total: 1 });
    assert.equal((await (await requestRun({})).json()).status, 'running');
    for (let attempt = 0; attempt < 100 && readFileSync(log, 'utf8') !== 'run\nrun\nrun\nrun\n'; attempt++)
      await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(readFileSync(log, 'utf8'), 'run\nrun\nrun\nrun\n');
    await page.reload();
    await page.getByText('Analyzing screenshots… 1 / 1', { exact: true }).waitFor();
    const disable = await page.request.put(pluginApi + '/enabled', { data: { enabled: false } });
    assert.equal(disable.status(), 200);
    assert.equal((await requestRun({})).status(), 409);
    assert.equal((await page.request.get(timeline + query)).status(), 409);
    assert.equal(readFileSync(completed, 'utf8'), 'done\ndone\ndone\n');
    await page.evaluate(() => PluginUI.refresh());
    await selectedRecording('with-frames');
    assert.equal(await tab.count(), 0);
    await close();
    await start();
    await page.goto(url + '/' + ocrLink('with-frames'));
    await selectedRecording('with-frames');
    assert.equal((await getPlugin()).enabled, false);
    assert.equal(await tab.count(), 0);
    assert.deepEqual(downloads, []);
    assert.deepEqual(errors, []);

    const testBundle = buildSync({
      stdin: {
        resolveDir: join(__dirname, '../src/plugins/screen-ocr'),
        contents: `
          import { scenarioRegistry } from './scenarios/registry';
          import { mountScenarioPicker } from './frontend/scenario-picker';
          const scenarios = [...scenarioRegistry, {
            id: 'fixture-scenario', title: 'Fixture scenario',
            description: 'Test-only recognition scenario.', availability: 'available',
          }];
          mountScenarioPicker({ element: document.body, signal: new AbortController().signal }, scenarios);
        `,
      },
      bundle: true,
      write: false,
    }).outputFiles[0].text;
    await page.route(url + '/fixture-scenarios', route => route.fulfill({
      contentType: 'text/html', body: '<script defer src="/fixture-scenarios.js"></script>',
    }));
    await page.route(url + '/fixture-scenarios.js', route => route.fulfill({
      contentType: 'text/javascript', body: testBundle,
    }));
    await page.goto(url + '/fixture-scenarios');
    assert.deepEqual(await scenario.locator('option').allTextContents(), ['Jira issue timeline', 'Fixture scenario']);
    await scenario.selectOption('fixture-scenario');
    await page.getByText('Test-only recognition scenario.', { exact: true }).waitFor();
    await page.getByText('Available', { exact: true }).waitFor();
    console.log('Screen OCR browser smoke passed: upgrade, navigation, engine probing, runs, cancellation and scenario selection.');
  } finally {
    await browser?.close();
    if (server?.listening) await close();
    if (previousEngine === undefined) delete process.env.SCREEN_OCR_PYTHON;
    else process.env.SCREEN_OCR_PYTHON = previousEngine;
    rmSync(root, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
