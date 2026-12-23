const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');
const { Controller } = require('../dist/src/core/meetings/controller');
const { Scheduler } = require('../dist/src/core/scheduling/schedules');
const { createApp } = require('../dist/src/server/app');
const { scenarioStorageKey } = require('../dist/src/plugins/ai-screen-analysis/scenario');

async function run() {
  const root = mkdtempSync(join(tmpdir(), 'ma-browser-screen-analysis-'));
  const pluginId = 'ai-screen-analysis';
  const pluginPath = '/api/plugins/' + pluginId;
  const endpoint = pluginPath + '/jira-issue-keys';
  const settingsLink = '#settings/' + pluginId;
  const analysisLink = '#meeting/with-frames/plugin-ai-screen-analysis-analysis';
  const [firstIssueImage, nextIssueImage] = ['white', 'black'].map(color => execFileSync(process.env.FFMPEG || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':s=32x32', '-frames:v', '1',
    '-threads', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
  ]));
  const screenshots = [firstIssueImage, firstIssueImage, nextIssueImage];
  const screenshotFiles = screenshots.map((screenshot, index) => ({
    id: 'screenshot-' + (index + 1), name: 'shot-' + (index + 1) + '.jpg', kind: 'screenshot', status: 'ready', bytes: screenshot.length,
  }));
  let browser, server;
  try {
    mkdirSync(join(root, 'settings'));
    writeFileSync(join(root, 'settings/plugins.json'), JSON.stringify({
      version: 1, plugins: { [pluginId]: { enabled: true, settings: {} } },
    }));
    for (const [id, files] of [
      ['with-frames', screenshotFiles],
      ['skip-frames', screenshotFiles.slice(0, 1)],
      ['empty-frames', []],
    ]) {
      const directory = join(root, 'recordings', id);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'session.json'), JSON.stringify({
        id, meetingName: id, recordingMode: 'screenshots', botName: 'Notes', status: 'completed',
        createdAt: '2026-11-30T00:00:00Z', files,
      }));
      writeFileSync(join(directory, 'transcription.json'), JSON.stringify({ status: 'completed', transcript: {
        audioFileId: 'audio', audioFile: 'audio.webm', language: 'en', diarize: false, model: 'nova-3',
        createdAt: '2026-11-30T00:00:00Z', text: 'Fixture transcript', segments: [],
      } }));
      for (const [index, file] of files.entries()) {
        writeFileSync(join(directory, file.name), screenshots[index]);
        writeFileSync(join(directory, file.name + '.json'), JSON.stringify({ capturedAtMs: 1795996800000 + index * 15000 }));
      }
    }
    let responseMode = 'complete';
    let completedRequests = 0;
    const authorizations = [];
    const aiFetch = async (target, options) => {
      assert.equal(target, 'https://api.openai.com/v1/chat/completions');
      assert.equal(JSON.parse(options.body).model, 'gpt-4.1');
      authorizations.push(new Headers(options.headers).get('authorization'));
      const mode = responseMode;
      await delay(mode === 'pending' ? 6000 : 150, undefined, { signal: options.signal });
      if (mode === 'partial') responseMode = 'invalid';
      const content = mode === 'partial'
        ? '{"addressBarKey":"PART-789","issueHeaderKey":null}'
        : mode === 'invalid'
        ? 'Не удалось завершить задачу и проверить ответ. Попробуйте ещё раз.'
        : JSON.stringify(completedRequests++ === 0
          ? { addressBarKey: 'FIX-123', issueHeaderKey: 'FIX-53' }
          : { addressBarKey: null, issueHeaderKey: 'NEXT-456' });
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    };
    const controller = new Controller(root, () => { throw Error('No Zoom joins allowed'); });
    server = createApp(controller, { publicDir: join(__dirname, '../public'), scheduler: new Scheduler(root, controller), aiFetch });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL });
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const errors = [], downloads = [], actions = [];
    let reads = 0;
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.includes('/files/')) downloads.push(path);
      if (path === endpoint) reads++;
      if (path.startsWith(endpoint + '-') && request.method() === 'POST') actions.push([path, request.postDataJSON()]);
    });

    const tab = page.getByRole('tab', { name: 'AI Screen Analysis', exact: true });
    const scenario = page.getByRole('combobox', { name: 'Scenario', exact: true });
    const settings = page.locator('#plugin-settings-' + pluginId);
    const providerPicker = settings.getByRole('combobox', { name: 'Provider', exact: true });
    const model = settings.getByRole('combobox', { name: 'Model', exact: true });
    const saveModel = settings.getByRole('button', { name: 'Save model', exact: true });
    const configure = page.getByRole('link', { name: 'Configure model in Settings', exact: true });
    const configuredModel = page.getByText('Vision model · OpenAI · gpt-4.1 · https://api.openai.com/v1/chat/completions', { exact: true });
    const start = page.getByRole('button', { name: 'Run analysis', exact: true });
    const continueAnalysis = page.getByRole('button', { name: 'Continue', exact: true });
    const cancel = page.getByRole('button', { name: 'Cancel analysis', exact: true });
    const status = text => page.getByRole('status').filter({ hasText: text }).waitFor();
    await page.goto(url + '/' + analysisLink);
    await tab.waitFor();
    await scenario.waitFor();
    assert.equal(await scenario.inputValue(), 'jira-issue-keys');
    await configure.waitFor();
    assert.ok(await start.isDisabled());

    for (const [provider, name] of [['zai', 'glm-5.3-flash'], ['openai', 'gpt-4.1']]) {
      const configured = await page.request.put(url + '/api/settings/ai', {
        data: { provider, model: name, apiKey: 'fixture-private-key', activate: provider === 'zai' },
      });
      assert.equal(configured.status(), 200);
    }
    await page.reload();
    await configure.waitFor();
    assert.ok(await start.isDisabled(), 'Available vision models must not implicitly configure the plugin');
    await configure.click();
    await page.waitForURL('**/' + settingsLink);
    await model.waitFor();
    assert.deepEqual((await providerPicker.locator('option').evaluateAll(options => options.map(option => option.value))).sort(), ['', 'openai', 'zai']);
    assert.equal(await model.inputValue(), '');
    assert.ok(await model.isDisabled());
    assert.ok(await saveModel.isDisabled());
    await providerPicker.selectOption('zai');
    assert.deepEqual((await model.locator('option').evaluateAll(options => options.map(option => option.value))).sort(),
      ['', 'glm-4.6v-flash', 'glm-4.6v-flashx', 'glm-5.3-flash', 'glm-5.4']);
    await model.selectOption('glm-5.4');
    await saveModel.click();
    await status('Vision model saved.');
    const aiSettings = await (await page.request.get(url + '/api/settings/ai')).json();
    assert.equal(aiSettings.provider, 'zai');
    assert.equal(aiSettings.providers.zai.model, 'glm-5.3-flash');
    await page.reload();
    await providerPicker.waitFor();
    assert.equal(await providerPicker.inputValue(), 'zai');
    assert.equal(await model.inputValue(), 'glm-5.4');

    await providerPicker.selectOption('openai');
    assert.equal(await model.inputValue(), '');
    await model.selectOption('gpt-4.1');
    await saveModel.click();
    await status('Vision model saved.');
    await page.reload();
    await model.waitFor();
    assert.equal(await providerPicker.inputValue(), 'openai');
    assert.equal(await model.inputValue(), 'gpt-4.1');

    const budget = settings.getByRole('combobox', { name: 'Request budget', exact: true });
    const limit = settings.getByLabel('Maximum network attempts per operation');
    assert.equal(await budget.inputValue(), 'automatic');
    assert.equal(await limit.isVisible(), false);
    assert.equal(await settings.getByLabel('Automatic retries').inputValue(), 'transient-errors');
    await budget.selectOption('fixed');
    await limit.fill('4');
    await settings.getByLabel('Automatic retries').selectOption('timeouts');
    await settings.getByRole('button', { name: 'Save request policy' }).click();
    await status('Request policy saved.');
    const generate = page.getByRole('button', { name: 'Generate summary', exact: true });
    const analysisPrerequisite = page.getByRole('link', { name: 'Open AI Screen Analysis', exact: true });
    await page.goto(url + '/#meeting/skip-frames/summary');
    await analysisPrerequisite.waitFor();
    assert.ok(await generate.isDisabled());
    await analysisPrerequisite.click();
    await page.getByRole('button', { name: 'Skip AI Screen Analysis', exact: true }).click();
    await status('Screen analysis skipped for summary generation.');
    await page.goto(url + '/#meeting/skip-frames/summary');
    await page.getByText('No summary yet.', { exact: true }).waitFor();
    assert.ok(await generate.isEnabled());
    await page.reload();
    await page.getByText('No summary yet.', { exact: true }).waitFor();
    assert.ok(await generate.isEnabled(), 'The skipped choice survives reload');
    assert.equal(authorizations.length, 0);
    actions.length = 0;
    await page.goto(url + '/#meeting/with-frames/summary');
    await analysisPrerequisite.waitFor();
    assert.ok(await generate.isDisabled(), 'Skipping applies only to the selected meeting');
    await page.goto(url + '/' + analysisLink);
    await status('Ready to analyze.');
    await configuredModel.waitFor();
    assert.equal(await settings.getByRole('combobox', { name: 'Model', exact: true }).count(), 0);
    await page.getByText('3 ready screenshots', { exact: true }).waitFor();
    await page.getByText(/upper 30% of screenshots is sent to the configured model.*provider may charge/).waitFor();
    await page.getByText(/Up to 4 network requests.*Up to two retries per image/).waitFor();
    assert.deepEqual(actions, [], 'Opening the tab must never start analysis');
    const rotated = await page.request.put(url + '/api/settings/ai', {
      data: { provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-rotated-key', activate: false },
    });
    assert.equal(rotated.status(), 200);
    const rejected = page.waitForResponse(response => new URL(response.url()).pathname === endpoint + '-run');
    await start.click();
    assert.equal((await rejected).status(), 409);
    await status('credentials have changed');
    assert.ok(await start.isDisabled());
    await page.getByRole('button', { name: 'Refresh status', exact: true }).click();
    await configuredModel.waitFor();
    await status('Ready to analyze.');
    assert.deepEqual(authorizations, []);
    actions.length = 0;

    let interruptedStatusReads = 0;
    await page.route('**/jira-issue-keys?meetingId=with-frames', async route => {
      interruptedStatusReads++;
      await route.abort('failed');
    }, { times: 1 });
    await start.click();
    await status('Analyzing screenshots… 0 / 3');
    assert.ok(await start.isDisabled());
    await status('Analysis complete.');
    assert.deepEqual(authorizations, ['Bearer fixture-rotated-key', 'Bearer fixture-rotated-key']);
    assert.equal(interruptedStatusReads, 1, 'The browser recovers from a lost status response');
    assert.equal(actions.length, 1, 'Recovering status does not start another analysis');
    const issue = page.getByRole('listitem').filter({ hasText: 'FIX-123' });
    const range = issue.getByText('· 00:00:00–00:00:30 UTC (estimated end)', { exact: true });
    const nextIssue = page.getByRole('listitem').filter({ hasText: 'NEXT-456' });
    const screenshotEvidence = issue.getByRole('link', { name: 'Screenshot 2', exact: true });
    await range.waitFor();
    await nextIssue.getByText('· 00:00:30 UTC', { exact: true }).waitFor();
    await page.getByText(/3 selected screenshots · 2 unique images seen · 1 cache hit · 0 checkpoint hits/).waitFor();
    await page.getByText(/2 network attempts · 0 retries · 2 successful · 0 failed · 0 unknown/).waitFor();
    assert.equal(await screenshotEvidence.isVisible(), false);
    await issue.getByText('2 screenshots', { exact: true }).click();
    assert.deepEqual(await issue.getByRole('link').allTextContents(), ['Screenshot 1', 'Screenshot 2']);
    const [download] = await Promise.all([page.waitForEvent('download'), screenshotEvidence.click()]);
    assert.equal(download.suggestedFilename(), 'with-frames-shot-2.jpg');
    assert.deepEqual(readFileSync(await download.path()), firstIssueImage, 'download must contain the original uncropped screenshot');

    responseMode = 'pending';
    await page.route('**/jira-issue-keys-run?meetingId=with-frames', async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort('failed');
    }, { times: 1 });
    const actionsBeforeLostResponse = actions.length;
    await start.click();
    await status('Analyzing screenshots… 0 / 3');
    assert.equal(actions.length, actionsBeforeLostResponse + 1, 'A lost start response is resolved by reading status');
    await cancel.click();
    await status('Analysis cancelled.');
    await range.waitFor();
    const selected = actions[0]?.[1].selection;
    assert.match(selected, /^[a-f0-9]{64}$/);
    const preview = { selectedFrames: 3, maxAttempts: 4, retryPolicy: 'timeouts', maxRetriesPerImage: 2, maximumRequests: 4, selection: selected };
    for (const [,body] of actions.slice(0,2)) assert.match(body.formVersion, /^[a-f0-9]{64}$/);
    assert.deepEqual(actions.map(([path,{formVersion,...body}]) => [path,body]), [
      [endpoint + '-run', { provider: 'openai', selection: selected, preview }],
      [endpoint + '-run', { provider: 'openai', selection: selected, preview }],
      [endpoint + '-cancel', {}],
    ]);

    responseMode = 'partial';
    await continueAnalysis.click();
    await status('The model returned invalid Jira issue data.');
    await page.getByText('FIX-123', { exact: true }).waitFor();
    const callsBeforePreview = authorizations.length;
    await page.getByRole('button', { name: 'Save partial timeline for summary', exact: true }).click();
    const partial = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Partial Jira timeline' }) }).last();
    await partial.getByText('Based on the first 2 of 3 screenshots.', { exact: true }).waitFor();
    const partialIssue = partial.getByRole('listitem').filter({ hasText: 'PART-789' });
    await partialIssue.getByText('· 00:00:00–00:00:15 UTC', { exact: true }).waitFor();
    await partialIssue.getByText('2 screenshots', { exact: true }).click();
    assert.deepEqual(await partialIssue.getByRole('link').allTextContents(), ['Screenshot 1', 'Screenshot 2']);
    assert.equal(authorizations.length, callsBeforePreview, 'Preview must not call the model');
    await range.waitFor();
    assert.equal(await partial.getByRole('link', { name: 'Review and generate summary' }).getAttribute('href'),
      '#meeting/with-frames/summary');
    await partial.getByRole('link', { name: 'Review and generate summary' }).click();
    await page.getByText('No summary yet.', { exact: true }).waitFor();
    assert.ok(await generate.isEnabled(), 'Saved screen results with a Jira key unlock summary');
    await tab.click();
    await page.reload();
    await partial.getByText('PART-789', { exact: true }).waitFor();
    await range.waitFor();

    responseMode = 'pending';
    await continueAnalysis.click();
    await status('Analyzing screenshots… 0 / 3');
    await page.getByRole('tab', { name: 'Recording', exact: true }).click();
    await scenario.waitFor({ state: 'detached' });
    const readsOnExit = reads;
    await delay(1200);
    assert.equal(reads, readsOnExit, 'Polling must stop after leaving the tab');
    await tab.click();
    await status('Analyzing screenshots… 2 / 3');
    await page.getByText('FIX-123', { exact: true }).waitFor();
    await configuredModel.waitFor();
    await cancel.click();
    await status('Analysis cancelled.');

    const changed = await page.request.put(url + '/api/settings/ai', {
      data: { provider: 'openai', model: 'gpt-4.1-mini', activate: false },
    });
    assert.equal(changed.status(), 200);
    await page.reload();
    await status('Analysis cancelled.');
    assert.ok(await continueAnalysis.isEnabled(), 'Changing the summary model preserves the ability to continue');
    await configuredModel.waitFor();
    const removed = await page.request.delete(url + '/api/settings/ai', { data: { provider: 'openai' } });
    assert.equal(removed.status(), 200);
    await page.reload();
    await configure.waitFor();
    assert.ok(await start.isDisabled(), 'A missing provider key makes the saved vision model unavailable');
    await page.getByText('FIX-123', { exact: true }).waitFor();
    const reportFile = join(root, 'plugins', pluginId, scenarioStorageKey('jira-issue-keys', 'with-frames') + '.json');
    const saved = JSON.parse(readFileSync(reportFile, 'utf8'));
    delete saved.result.statistics;
    delete saved.statistics;
    for (const detection of saved.result.detections) {
      for (const frame of detection.frames) delete frame.fileId;
    }
    const legacyReport = JSON.stringify(saved);
    writeFileSync(reportFile, legacyReport);
    await page.reload();
    await page.getByText(/3 screenshots · 2 unique images · 1 duplicate reused · Network attempt history unavailable$/).waitFor();
    await issue.getByText('2 screenshots', { exact: true }).click();
    assert.equal(await screenshotEvidence.getAttribute('href'), '/api/sessions/with-frames/files/screenshot-2');
    assert.equal(readFileSync(reportFile, 'utf8'), legacyReport, 'opening a legacy report must not rewrite it');
    await configure.click();
    await settings.getByRole('status').filter({ hasText: 'gpt-4.1 is unavailable' }).waitFor();
    assert.equal(await model.inputValue(), '');
    assert.equal(await budget.inputValue(), 'fixed');
    await budget.selectOption('automatic');
    await settings.getByRole('button', { name: 'Save request policy' }).click();
    await status('Request policy saved.');
    await page.reload();
    await budget.waitFor();
    assert.equal(await budget.inputValue(), 'automatic');
    assert.equal(await limit.isVisible(), false);
    assert.equal(await settings.getByLabel('Automatic retries').inputValue(), 'timeouts');

    await page.goto(url + '/#meeting/empty-frames/plugin-ai-screen-analysis-analysis');
    await page.waitForURL('**/#meeting/empty-frames/recording');
    assert.equal(await tab.count(), 0);
    const disabled = await page.request.put(url + pluginPath + '/enabled', { data: { enabled: false } });
    assert.equal(disabled.status(), 200);
    await page.reload();
    await page.goto(url + '/' + analysisLink);
    await page.waitForURL('**/#meeting/with-frames/recording');
    assert.equal(await tab.count(), 0);
    assert.deepEqual(downloads, ['/api/sessions/with-frames/files/screenshot-2']);
    assert.deepEqual(errors, []);
    console.log('AI Screen Analysis browser smoke passed: independent saved model, manual runs, progress, saved time ranges and evidence, cancellation and tab cleanup.');
  } finally {
    await browser?.close();
    if (server?.listening) await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    rmSync(root, { force: true, recursive: true });
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
