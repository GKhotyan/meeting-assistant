const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createServer } = require('node:http');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { Controller } = require('../dist/src/core/meetings/controller');
const { CompatibleModelSettings } = require('../dist/src/infrastructure/settings/compatible-models');
const { createApp } = require('../dist/src/server/app');

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () =>
  resolve('http://127.0.0.1:' + server.address().port)));
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

async function run() {
  const root = mkdtempSync(join(tmpdir(), 'ma-browser-jira-'));
  const previousEngine = process.env.SCREEN_OCR_PYTHON;
  const engine = join(root, 'fixture-engine');
  const modeFile = join(root, 'ocr-mode');
  const calls = [];
  const writes = [];
  const meetingComments = new Map();
  let secondIssueAvailable = false;
  const token = 'fixture-token';
  let description = 'Before <script>x</script>';
  let holdIssue, issueStarted, browser, app, mock;
  try {
    mkdirSync(join(root, 'settings'));
    writeFileSync(join(root, 'settings/plugins.json'), JSON.stringify({
      version: 1, plugins: {
        'screen-ocr': { enabled: true, settings: {} },
        'ai-screen-analysis': { enabled: true, settings: {} },
      },
    }));
    const screenshot = { id: 'screenshot-000000', name: 'shot.jpg', kind: 'screenshot', status: 'ready', bytes: 4 };
    for (const id of ['with-frames', 'empty-report', 'no-report', 'ai-only']) {
      const dir = join(root, 'recordings', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'session.json'), JSON.stringify({
        id, meetingName: id, recordingMode: 'screenshots', botName: 'Notes', status: 'completed',
        createdAt: '2026-11-30T00:00:00Z', files: [screenshot],
      }));
      writeFileSync(join(dir, screenshot.name), Buffer.from([255, 216, 255, 217]));
    }
    const daily = join(root, 'recordings', 'daily');
    mkdirSync(daily, { recursive: true });
    writeFileSync(join(daily, 'session.json'), JSON.stringify({
      id: 'daily', meetingName: 'Daily', botName: 'Notes', status: 'completed', files: [],
      createdAt: '2026-11-30T00:00:00Z',
    }));
    const text = 'Посмотрела задачку 40 59. По задаче 4059 всё хорошо. Встречаемся в 12 30.';
    writeFileSync(join(daily, 'transcription.json'), JSON.stringify({ status: 'completed', transcript: {
      audioFileId: 'audio', audioFile: 'audio.webm', language: 'ru', diarize: true, model: 'nova-3',
      createdAt: '2026-11-30', text, segments: [{ start: 0, end: 10, text, speaker: 0 }],
    } }));
    const profile = new CompatibleModelSettings(root).save(undefined, {
      name: 'Preview', baseUrl: 'https://preview.invalid/v1', model: 'review-model',
    });
    const summaryPath = join(root, 'recordings', 'with-frames', 'summary.json');
    const result = { provider: profile.id, model: 'old', text: '## ABC-1 — Checkout\n**Jira additions:**\nKeep checkout <open>.', prompt: '',
      createdAt: '2026-11-30T01:00:00Z', transcriptHash: 'fixture' };
    writeFileSync(summaryPath, JSON.stringify({ status: 'completed', result }));
    const previewCalls = [];
    const analysisDirectory = join(root, 'plugins', 'ai-screen-analysis');
    mkdirSync(analysisDirectory, { recursive: true });
    function saveAiReport(id) {
      const digest = createHash('sha256').update(id).digest('hex');
      writeFileSync(join(analysisDirectory, 'jira-issue-keys-' + digest + '.json'), JSON.stringify({
        status: 'completed', result: {
          provider: 'openai', name: 'OpenAI', model: 'gpt-4.1', screenshots: 1, requests: 1,
          detections: [{ issueKey: 'FIX-123', frames: [{ number: 1 }] }],
        },
      }));
    }
    saveAiReport('ai-only');
    writeFileSync(engine, `#!/usr/bin/env node
      if (process.argv.at(-1) === '--check') process.exit(0);
      const mode = require('node:fs').readFileSync(${JSON.stringify(modeFile)}, 'utf8');
      if (mode === 'fail') process.exit(1);
      const issueKeys = mode === 'empty' ? [] : ['ABC-1', 'ABC-2', 'ABC-1'];
      const firstCaptureMs = 1795996800000;
      console.log(JSON.stringify({ issueKeys, firstCaptureMs, timingNote: 'Test interval.',
        intervals: issueKeys.map((issueKey, i) => ({ issueKey, startMs: firstCaptureMs + i * 5000,
          endMs: firstCaptureMs + (i + 1) * 5000, endEstimated: false })) }));
    `, { mode: 0o700 });
    process.env.SCREEN_OCR_PYTHON = engine;
    mock = createServer(async (req, res) => {
      calls.push(req.url);
      const send = (status, data) => {
        if (!res.destroyed) res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      };
      if (req.headers.authorization !== 'Basic ' + Buffer.from('user@example.com:' + token).toString('base64'))
        return send(401, { message: 'private upstream error' });
      if (req.url === '/rest/api/2/myself') return send(200, { accountId: 'fixture' });
      if (req.url === '/rest/api/3/project/PIM')
        return send(200, { id: '10001', key: 'PIM', name: 'Product Information' });
      if (req.url === '/rest/api/3/project/10001/statuses')
        return send(200, [{ name: 'Bug', statuses: [{ name: 'Open' }, { name: 'Verified' }] },
          { name: 'Task', statuses: [{ name: 'Open' }] }]);
      const fieldRead = /^\/rest\/api\/3\/issue\/ABC-([12])\?fields=customfield_17589&expand=names,schema$/.exec(req.url);
      if (fieldRead) {
        const id = fieldRead[1] === '1' ? '10042' : '10043';
        return send(200, { id, key: 'ABC-' + fieldRead[1], fields: { customfield_17589: meetingComments.get(id) ?? null },
          names: { customfield_17589: 'Meeting Assistant Comment' },
          schema: { customfield_17589: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:longtext' } },
        });
      }
      const fieldWrite = /^\/rest\/api\/3\/issue\/(1004[23])$/.exec(req.url);
      if (fieldWrite && req.method === 'PUT') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const update = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (typeof update.fields?.customfield_17589 !== 'string')
          return send(400, { errors: { customfield_17589: 'Operation value must be a string.' } });
        writes.push(update);
        meetingComments.set(fieldWrite[1], update.fields.customfield_17589);
        return send(204);
      }
      if (req.url.startsWith('/rest/api/3/issue/ABC-1?')) {
        issueStarted?.();
        await holdIssue;
        return send(200, { key: 'ABC-1', fields: {
          summary: 'Checkout', status: { name: 'In Progress' },
          description: { type: 'doc', version: 1, content: [{ type: 'paragraph',
            content: [{ type: 'text', text: description }] }] },
        } });
      }
      if (req.url.startsWith('/rest/api/3/issue/PIM-4059?'))
        return send(200, { key: 'PIM-4059', fields: { summary: 'Catalog import', description: 'Import all variants' } });
      if (secondIssueAvailable && req.url.startsWith('/rest/api/3/issue/ABC-2?'))
        return send(200, { key: 'ABC-2', fields: { summary: 'Secondary checkout', description: 'Keep the secondary checkout available' } });
      if (req.url.startsWith('/rest/api/3/issue/FIX-123?'))
        return send(200, { key: 'FIX-123', fields: { summary: 'Search', status: { name: 'Open' } } });
      return send(404, { message: 'private upstream error' });
    });
    const mockUrl = await listen(mock);
    const controller = new Controller(root, () => { throw Error('No Zoom joins allowed'); });
    const pim = controller.projects.create('PIM');
    controller.setProject('daily', pim.id);
    const hrm = controller.projects.create('HRM');
    app = createApp(controller, { publicDir: join(__dirname, '../public'), password: 'app-fixture',
      aiFetch: async (target, init) => {
        const { model, messages } = JSON.parse(init.body);
        previewCalls.push([String(target), model]);
        assert.match(messages[0].content, /Jira additions/);
        const first = '## ABC-1 — Checkout\n**Jira additions:**\nKeep checkout open through Friday.';
        const second = '## ABC-2 — Secondary checkout\n**Jira additions:**\nReview secondary checkout.';
        const content = secondIssueAvailable ? first + '\n\n' + second : first;
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
      },
      jiraFetch: (url, init) => {
        const target = new URL(url);
        assert.equal(target.origin, 'https://team.atlassian.net');
        return fetch(mockUrl + target.pathname + target.search, init);
      },
    });
    const url = await listen(app);
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
    const context = await browser.newContext({ httpCredentials: { username: 'assistant', password: 'app-fixture' } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    const analysisRuns = [];
    let issueReads = 0;
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'GET' && path === '/api/plugins/jira/issue-sources') issueReads++;
      if (request.method() === 'POST' && /\/(ai-screen-analysis|screen-ocr)\/.*-run$/.test(path)) analysisRuns.push(path);
    });
    const request = (method, path, data, headers) => page.request.fetch(url + '/api/plugins/' + path,
      { method, data, headers });
    const issues = id => 'jira/issues?meetingId=' + id;
    const toggle = enabled => request('PUT', 'jira/enabled', { enabled });
    const jiraTab = page.getByRole('tab', { name: 'Jira', exact: true });
    const jiraLink = id => '#meeting/' + id + '/plugin-jira-issues';
    const recording = id => page.waitForFunction(id => location.hash === '#meeting/' + id + '/recording', id);
    const open = id => page.goto(url + '/' + jiraLink(id));
    const settings = () => page.getByRole('tab', { name: 'Settings', exact: true }).click();
    const card = page.locator('.plugin-card').filter({ has: page.getByRole('heading', { name: 'Jira Cloud' }) });
    const enable = card.getByRole('button', { name: 'Enable Jira Cloud' });
    const disable = card.getByRole('button', { name: 'Disable Jira Cloud' });
    const save = card.getByRole('button', { name: 'Save connection' });
    const check = card.getByRole('button', { name: 'Test connection' });
    const base = card.getByLabel('Jira site URL');
    const email = card.getByLabel('Atlassian email');
    const secret = card.getByLabel('API token');
    const configure = async value => {
      await base.fill('https://team.atlassian.net/');
      await email.fill('user@example.com');
      await secret.fill(value);
      await save.click();
      await card.getByText('Connection settings saved.').waitFor();
    };
    const catalog = await request('GET', 'jira');
    assert.equal(catalog.status(), 200);
    assert.equal((await catalog.json()).enabled, false);
    for (const [method, path, data] of [['GET', 'jira/connection'], ['PUT', 'jira/connection', {}],
      ['POST', 'jira/test-connection', {}], ['POST', issues('with-frames'), {}]])
      assert.equal((await request(method, path, data)).status(), 409);
    assert.equal((await fetch(url + '/api/plugins/jira/connection')).status, 401);
    await open('with-frames');
    await recording('with-frames');
    assert.equal(await jiraTab.count(), 0);
    await settings();
    await enable.waitFor();
    assert.equal(await base.count(), 0);
    assert.deepEqual(calls, []);

    await enable.click();
    await disable.waitFor();
    await open('no-report');
    await jiraTab.waitFor();
    await page.getByRole('link', { name: 'Configure Jira in Settings' }).waitFor();
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const hiddenReads = issueReads;
    await page.waitForTimeout(1700);
    assert.equal(issueReads, hiddenReads, 'Jira must pause polling while hidden');
    const resumed = page.waitForRequest(req => new URL(req.url()).pathname === '/api/plugins/jira/issue-sources', { timeout: 1000 });
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await resumed;

    const analyze = async (id, mode, expected) => {
      writeFileSync(modeFile, mode);
      const status = 'screen-ocr/jira-issue-timeline?meetingId=' + id;
      const response = await request('POST', status.replace('?', '-run?'), {});
      assert.equal(response.status(), 200);
      assert.equal((await response.json()).status, 'running');
      for (let attempt = 0; attempt < 100; attempt++) {
        const state = await (await request('GET', status)).json();
        if (state.status !== 'running') {
          assert.equal(state.status, expected);
          return state.result;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw Error('OCR job did not finish');
    };
    assert.deepEqual((await analyze('empty-report', 'empty', 'idle')).issueKeys, []);
    await open('empty-report');
    await jiraTab.waitFor();
    await page.getByRole('link', { name: 'Configure Jira in Settings' }).waitFor();
    assert.equal(await analyze('no-report', 'fail', 'failed'), undefined);
    await open('no-report');
    await jiraTab.waitFor();
    await page.getByRole('link', { name: 'Configure Jira in Settings' }).waitFor();

    await open('with-frames');
    await jiraTab.waitFor();
    await analyze('with-frames', 'keys', 'idle');
    await jiraTab.waitFor();
    await jiraTab.click();
    const configureLink = page.getByRole('link', { name: 'Configure Jira in Settings' });
    await configureLink.waitFor();
    await page.reload();
    await configureLink.click();
    await configure('incorrect-token');
    assert.deepEqual(calls, []);
    await check.click();
    await card.getByText('Jira rejected the email or API token.').waitFor();
    await configure(token);
    assert.equal((await request('POST', 'jira/test-connection', {}, { Origin: 'https://other.invalid' })).status(), 403);
    await check.click();
    await card.getByText('Jira connection successful.').waitFor();
    assert.deepEqual(calls, ['/rest/api/2/myself', '/rest/api/2/myself']);
    assert.equal(await secret.inputValue(), '');
    assert.doesNotMatch(await (await request('GET', 'jira/connection')).text(), /fixture-token/);
    assert.doesNotMatch(readFileSync(join(root, 'settings/api-keys.json'), 'utf8'), /fixture-token/);

    assert.deepEqual((await analyze('with-frames', 'fail', 'failed')).issueKeys, ['ABC-1', 'ABC-2', 'ABC-1']);
    saveAiReport('with-frames');
    assert.equal((await request('PUT', 'screen-ocr/enabled', { enabled: false })).status(), 200);
    delete process.env.SCREEN_OCR_PYTHON;
    assert.equal((await request('GET', 'screen-ocr/jira-issue-timeline?meetingId=with-frames')).status(), 409);
    await open('with-frames');
    await page.getByRole('tab', { name: 'OCR', exact: true }).waitFor({ state: 'detached' });
    await jiraTab.waitFor();
    const fetchButton = page.getByRole('button', { name: 'Fetch issues' });
    await fetchButton.waitFor();
    const source = page.getByRole('combobox', { name: 'Issue source' });
    await source.waitFor();
    assert.deepEqual(await source.locator('option').allTextContents(), ['Screen OCR', 'AI Screen Analysis']);
    assert.equal(await source.inputValue(), 'screen-ocr');
    assert.equal(calls.length, 2);
    assert.equal((await request('POST', issues('with-frames'), { keys: ['OTHER-9'] })).status(), 409);
    assert.equal((await request('POST', issues('no-report'), {})).status(), 200);
    assert.equal((await request('POST', issues('empty-report'), {})).status(), 200);
    assert.equal(calls.length, 2);
    let releaseFirstFetch;
    holdIssue = new Promise(resolve => { releaseFirstFetch = resolve; });
    const firstFetchStarted = new Promise(resolve => { issueStarted = resolve; });
    const firstFetchFinished = page.waitForResponse(response => response.request().method() === 'POST' &&
      response.url().includes('/jira/issue-sources?meetingId=with-frames'));
    await fetchButton.click();
    try {
      await firstFetchStarted;
      assert.equal((await page.request.delete(url + '/api/sessions/with-frames', { data: {} })).status(), 409);
      assert.equal(await fetchButton.isDisabled(), true);
      await page.getByRole('status').filter({ hasText: 'Fetching Jira issues' }).waitFor();
      assert.equal((await request('POST', issues('with-frames'), {})).status(), 409);
      await source.selectOption('ai-screen-analysis');
      await page.getByText('No Jira issues loaded yet.').waitFor();
    } finally { releaseFirstFetch(); }
    assert.equal((await firstFetchFinished).status(), 200);
    assert.equal(await source.inputValue(), 'ai-screen-analysis');
    assert.equal(await page.getByRole('link', { name: 'ABC-1' }).count(), 0);
    await source.selectOption('screen-ocr');
    await page.getByText('Checkout', { exact: true }).waitFor();
    await page.getByText('In Progress', { exact: true }).waitFor();
    await page.getByText('Description', { exact: true }).click();
    await page.getByText('Before <script>x</script>', { exact: true }).waitFor();
    await page.getByText('Unavailable issues: ABC-2').waitFor();
    assert.equal(await page.getByRole('link', { name: 'ABC-1' }).getAttribute('href'), 'https://team.atlassian.net/browse/ABC-1');
    assert.deepEqual(calls.slice(2).sort(), [
      '/rest/api/3/issue/ABC-1?fields=summary,status,description', '/rest/api/3/issue/ABC-2?fields=summary,status,description',
    ]);
    await page.reload();
    await page.getByText('Checkout', { exact: true }).waitFor();
    assert.equal(calls.length, 4, 'reopening uses the saved Jira results');
    await source.selectOption('ai-screen-analysis');
    await page.getByText('No Jira issues loaded yet.').waitFor();
    assert.equal(await page.getByText('Checkout', { exact: true }).count(), 0);
    const aiFetchStart = calls.length;
    await fetchButton.click();
    await page.getByRole('link', { name: 'FIX-123' }).waitFor();
    assert.deepEqual(calls.slice(aiFetchStart), ['/rest/api/3/issue/FIX-123?fields=summary,status,description']);
    await source.selectOption('screen-ocr');
    await page.getByRole('link', { name: 'ABC-1' }).waitFor();
    await page.getByText('Unavailable issues: ABC-2').waitFor();
    assert.equal(await page.getByRole('link', { name: 'FIX-123' }).count(), 0);
    await source.selectOption('ai-screen-analysis');
    await page.getByRole('link', { name: 'FIX-123' }).waitFor();
    const refreshedSources = page.waitForResponse(response => response.request().method() === 'GET' &&
      response.url().includes('/jira/issue-sources?meetingId=with-frames'));
    await refreshedSources;
    assert.equal(await source.inputValue(), 'ai-screen-analysis');
    assert.equal(calls.length, aiFetchStart + 1, 'switching sources never fetches Jira issues');

    await open('ai-only');
    await jiraTab.waitFor();
    await source.waitFor();
    assert.deepEqual(await source.locator('option').allTextContents(), ['AI Screen Analysis']);
    assert.equal(await source.inputValue(), 'ai-screen-analysis');
    await fetchButton.click();
    await page.getByRole('link', { name: 'FIX-123' }).waitFor();
    assert.deepEqual(analysisRuns, [], 'Jira fetches never rerun screenshot analysis');

    await open('with-frames');
    await page.getByRole('link', { name: 'ABC-1' }).waitFor();
    let releaseIssue;
    holdIssue = new Promise(resolve => { releaseIssue = resolve; });
    const started = new Promise(resolve => { issueStarted = resolve; });
    await fetchButton.click();
    await started;
    try {
      assert.equal((await toggle(false)).status(), 200);
      await page.evaluate(() => PluginUI.refresh());
      await recording('with-frames');
      assert.equal(await jiraTab.count(), 0);
    } finally { releaseIssue(); }
    assert.equal(await page.getByText('Checkout', { exact: true }).count(), 0);
    await settings();
    await enable.waitFor();
    assert.equal(await base.count(), 0);
    const disabledCalls = calls.length;
    assert.equal((await request('POST', issues('with-frames'), {})).status(), 409);
    assert.equal(calls.length, disabledCalls);
    await enable.click();
    await check.waitFor();
    assert.equal(await base.inputValue(), 'https://team.atlassian.net');
    assert.equal(await email.inputValue(), 'user@example.com');
    assert.equal(await secret.inputValue(), '');
    await open('with-frames');
    await fetchButton.waitFor();
    await page.getByText('Checkout', { exact: true }).waitFor();

    const previewTab = page.getByRole('tab', { name: 'Prepare Jira updates', exact: true });
    const meetingTabs = page.getByRole('tablist', { name: 'Meeting information' });
    const available = await meetingTabs.getByRole('tab').allTextContents();
    assert.equal(available[available.indexOf('Summary') + 1], 'Prepare Jira updates');
    await meetingTabs.getByRole('tab', { name: 'Summary', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForURL('**/plugin-jira-prepare-updates');
    await meetingTabs.getByRole('tab', { name: 'Prepare Jira updates', exact: true, selected: true }).waitFor();
    const prepare = page.getByRole('button', { name: 'Prepare updates', exact: true });
    assert.equal(await prepare.count(), 0);
    const update = page.locator('.jira-issues li').filter({ hasText: 'Keep checkout <open>.' });
    await update.waitFor();
    assert.equal(await update.locator('open').count(), 0);
    assert.deepEqual(previewCalls, []);

    const summaryWarning = page.getByText(/saved summary is out of date/i);
    await summaryWarning.waitFor();
    writeFileSync(summaryPath, JSON.stringify({ status: 'completed', result: { ...result, text: 'Changed summary' } }));
    await update.waitFor({ state: 'detached', timeout: 5000 });
    await page.reload();
    await page.getByText(/saved summary has no Jira additions/i).waitFor();
    assert.deepEqual(previewCalls, []);

    const { transcriptFingerprint } = require('../dist/src/core/summary/source');
    const { DEFAULT_SUMMARY_PROMPT } = require('../dist/src/core/summary/prompt');
    const transcript = JSON.parse(readFileSync(join(daily, 'transcription.json'), 'utf8')).transcript;
    const transcriptPath = join(root, 'recordings', 'with-frames', 'transcription.json');
    writeFileSync(transcriptPath, JSON.stringify({ status: 'completed', transcript }));
    writeFileSync(summaryPath, JSON.stringify({ status: 'completed', result: {
      ...result, transcriptHash: transcriptFingerprint(transcript), prompt: DEFAULT_SUMMARY_PROMPT,
    } }));
    await update.waitFor({ timeout: 5000 });
    await summaryWarning.waitFor({ state: 'hidden' });
    writeFileSync(transcriptPath, JSON.stringify({ status: 'completed', transcript: { ...transcript, text: 'Changed' } }));
    await summaryWarning.waitFor({ timeout: 5000 });
    assert.equal(await page.getByRole('button', { name: 'Send to Jira for ABC-1' }).count(), 0);

    const editor = await context.newPage();
    await editor.goto(url + '/' + jiraLink('with-frames'));
    await editor.getByRole('link', { name: 'ABC-1' }).waitFor();
    description = 'Changed from another tab';
    const fetched = editor.waitForResponse(response => response.url().includes('/jira/issue-sources?') &&
      response.request().method() === 'POST');
    await editor.getByRole('button', { name: 'Fetch issues', exact: true }).click();
    assert.equal((await fetched).status(), 200);
    await editor.getByText('Description', { exact: true }).click();
    await editor.getByText(description, { exact: true }).waitFor();
    await page.bringToFront();
    await update.waitFor();
    assert.deepEqual(previewCalls, []);
    assert.equal(calls.length, disabledCalls + 2);
    await editor.close();

    // Losing the selected source must not silently switch the preview to AI Screen Analysis.
    const reportPath = join(root, 'plugins', 'screen-ocr', 'jira-' +
      createHash('sha256').update('with-frames').digest('hex') + '.json');
    const report = readFileSync(reportPath);
    writeFileSync(reportPath, JSON.stringify({ ...JSON.parse(report), issueKeys: [], intervals: [] }));
    await update.waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await page.getByLabel('Issue source', { exact: true }).inputValue(), 'screen-ocr');
    await page.getByText(/preview is out of date/i).waitFor();
    writeFileSync(reportPath, report);
    await update.waitFor({ timeout: 5000 });
    assert.deepEqual(previewCalls, []);

    await open('daily');
    await page.getByText('No full issue keys found.', { exact: false }).waitFor();
    assert.equal(await fetchButton.isDisabled(), true);
    assert.equal(calls.length, disabledCalls + 2);

    const projectUrl = project => url + '/#project/' + project.id;
    await page.goto(projectUrl(pim));
    const tabs = page.getByRole('tablist', { name: 'Project information' });
    const projectTab = tabs.getByRole('tab', { name: 'Jira', exact: true });
    await page.bringToFront();
    await projectTab.click();
    await page.waitForURL(projectUrl(pim) + '/jira');
    const projectKey = page.getByLabel('Jira project key');
    const loadStatuses = page.getByRole('button', { name: 'Load statuses' });
    await projectKey.fill('pim');
    await page.getByRole('button', { name: 'Save project link' }).click();
    await page.getByText('Product Information (PIM)', { exact: true }).waitFor();
    assert.equal(calls.at(-1), '/rest/api/3/project/PIM');
    await loadStatuses.click();
    await page.getByRole('heading', { name: 'Bug' }).waitFor();
    await page.getByRole('heading', { name: 'Task' }).waitFor();
    await page.getByText('Verified', { exact: true }).waitFor();
    assert.equal(await page.getByText('Open', { exact: true }).count(), 2);
    await page.reload();
    await projectKey.waitFor();
    assert.equal(await projectKey.inputValue(), 'PIM');
    const beforeDaily = calls.length;
    await open('daily');
    await source.waitFor();
    assert.equal(await source.inputValue(), 'transcript');
    assert.equal(calls.length, beforeDaily);
    await fetchButton.click();
    await page.getByRole('link', { name: 'PIM-4059' }).waitFor();
    await page.getByText('Catalog import', { exact: true }).waitFor();
    await page.getByText('Description', { exact: true }).click();
    await page.getByText('Import all variants').waitFor();
    await page.reload();
    await page.getByRole('link', { name: 'PIM-4059' }).waitFor();
    assert.deepEqual(calls.slice(beforeDaily), ['/rest/api/3/issue/PIM-4059?fields=summary,status,description,project']);
    saveAiReport('daily');
    await source.locator('option[value="ai-screen-analysis"]').waitFor({ state: 'attached' });
    assert.equal(await source.inputValue(), 'transcript');
    await source.selectOption('ai-screen-analysis');
    await page.getByText('No Jira issues loaded yet.').waitFor();
    await source.selectOption('transcript');
    await page.getByRole('link', { name: 'PIM-4059' }).waitFor();
    assert.equal(calls.length, beforeDaily + 1);
    await open('with-frames');
    secondIssueAvailable = true;
    await source.selectOption('screen-ocr');
    await fetchButton.click();
    await page.getByRole('link', { name: 'ABC-2', exact: true }).waitFor();
    const aiSelection = await page.request.put(url + '/api/settings/ai/provider', { data: { provider: profile.id } });
    assert.equal(aiSelection.status(), 200);
    const summaryUrl = url + '/api/sessions/with-frames/summary';
    const { formVersion } = await (await page.request.get(summaryUrl)).json();
    assert.ok(formVersion);
    const beforeSummary = previewCalls.length;
    assert.equal((await page.request.post(summaryUrl, { data: { formVersion, regenerate: true } })).status(), 202);
    await previewTab.click();
    const integratedDraft = page.getByRole('tabpanel', { name: 'Prepare Jira updates' })
      .getByText('Keep checkout open through Friday.', { exact: true });
    await integratedDraft.waitFor();
    assert.equal(await prepare.isVisible(), false);
    await page.reload();
    await integratedDraft.waitFor();
    assert.equal(previewCalls.length, beforeSummary + 1);
    const sendDraft = page.getByRole('button', { name: 'Send to Jira for ABC-1' });
    const reviewStart = calls.length;
    await page.getByText('Meeting Assistant Comment · https://team.atlassian.net/browse/ABC-1', { exact: true }).waitFor();
    assert.equal(calls.length, reviewStart);
    const publishPath = 'jira/publish-issue-update?meetingId=with-frames';
    const preview = await (await request('GET', 'jira/issue-updates?meetingId=with-frames')).json();
    const reviewed = preview.sources.find(source => source.id === 'screen-ocr').publish[0];
    assert.equal((await request('POST', publishPath, {
      source: 'screen-ocr', issueKey: 'OTHER-9', formVersion: reviewed.formVersion,
    })).status(), 409);
    assert.equal(calls.length, reviewStart);
    const publicationDialogs = [];
    const dismissPublicationDialog = dialog => {
      publicationDialogs.push(dialog.message());
      return dialog.dismiss();
    };
    page.on('dialog', dismissPublicationDialog);
    await sendDraft.click();
    assert.deepEqual(publicationDialogs, []);
    await page.getByText('Sent to Jira.', { exact: true }).waitFor();
    assert.deepEqual(calls.slice(reviewStart), [
      '/rest/api/3/issue/ABC-1?fields=customfield_17589&expand=names,schema', '/rest/api/3/issue/10042',
    ]);
    assert.deepEqual(writes, [{ fields: { customfield_17589: 'Keep checkout open through Friday.' } }]);
    await page.reload();
    await sendDraft.click();
    assert.deepEqual(publicationDialogs, []);
    await page.getByText('Meeting Assistant Comment already has a value.', { exact: true }).waitFor();
    const firstRow = page.locator('.jira-issues li').filter({ has: sendDraft });
    const secondDraft = page.getByRole('button', { name: 'Send to Jira for ABC-2' });
    const secondRow = page.locator('.jira-issues li').filter({ has: secondDraft });
    const sendAll = page.getByRole('button', { name: 'Send all to Jira', exact: true });
    const batchStart = calls.length;
    await sendAll.click();
    await page.getByText('Sent to Jira: 1 of 2.', { exact: true }).waitFor();
    await firstRow.getByText('Meeting Assistant Comment already has a value.', { exact: true }).waitFor();
    await secondRow.getByText('Sent to Jira.', { exact: true }).waitFor();
    assert.deepEqual(calls.slice(batchStart), [
      '/rest/api/3/issue/ABC-1?fields=customfield_17589&expand=names,schema',
      '/rest/api/3/issue/ABC-2?fields=customfield_17589&expand=names,schema',
      '/rest/api/3/issue/10043',
    ]);
    assert.deepEqual(publicationDialogs, []);
    page.off('dialog', dismissPublicationDialog);
    assert.deepEqual(writes, [
      { fields: { customfield_17589: 'Keep checkout open through Friday.' } },
      { fields: { customfield_17589: 'Review secondary checkout.' } },
    ]);
    assert.equal(previewCalls.length, beforeSummary + 1);
    await page.goto(projectUrl(hrm) + '/jira');
    await projectKey.waitFor();
    assert.equal(await projectKey.inputValue(), '');
    assert.equal(await loadStatuses.isDisabled(), true);
    assert.equal((await toggle(false)).status(), 200);
    await page.evaluate(() => PluginUI.refresh());
    await page.waitForURL(projectUrl(hrm));
    assert.equal(await projectTab.isVisible(), false);
    assert.equal(await projectKey.count(), 0);
    assert.deepEqual(errors, []);
    console.log('Jira browser smoke passed: meeting issues, project binding, grouped statuses and activation gating.');
  } finally {
    await browser?.close();
    if (app?.listening) await close(app);
    if (mock?.listening) await close(mock);
    if (previousEngine === undefined) delete process.env.SCREEN_OCR_PYTHON;
    else process.env.SCREEN_OCR_PYTHON = previousEngine;
    rmSync(root, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
