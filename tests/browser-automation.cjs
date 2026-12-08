const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { appendFileSync, mkdtempSync, writeFileSync, rmSync, readFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { Controller } = require('../dist/src/core/meetings/controller');
const { Scheduler } = require('../dist/src/core/scheduling/schedules');
const { createApp } = require('../dist/src/server/app');

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () =>
  resolve('http://127.0.0.1:' + server.address().port)));
const close = server => server && new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

async function run() {
  const root = mkdtempSync(join(tmpdir(), 'ma-automation-browser-'));
  const previousEngine = process.env.SCREEN_OCR_PYTHON;
  const engine = join(root, 'ocr-fixture');
  const log = join(root, 'calls');
  const report = { issueKeys: ['ABC-42'], firstCaptureMs: 1792998002000, timingNote: 'fixture',
    intervals: [{ issueKey: 'ABC-42', startMs: 1792998002000, endMs: 1792998003000, endEstimated: true, audio: { startMs: 2000, endMs: 3000 } }] };
  writeFileSync(log, '');
  writeFileSync(engine, '#!/usr/bin/env node\n' +
    'if (!process.argv.includes("--check")) {\n' +
    '  require("node:fs").appendFileSync(' + JSON.stringify(log) + ', "ocr\\n");\n' +
    '  process.stdout.write(' + JSON.stringify(JSON.stringify(report)) + ');\n}\n', { mode: 0o700 });
  process.env.SCREEN_OCR_PYTHON = engine;
  const mark = name => appendFileSync(log, name + '\n');
  const workers = [], delivered = [], llmInputs = [], jiraFields = [];
  let releaseJira;
  const holdJira = new Promise(resolve => { releaseJira = resolve; });
  let server, receiver, browser;
  try {
    receiver = createServer(async (req, res) => {
      mark('n8n');
      let body = '';
      for await (const chunk of req) body += chunk;
      delivered.push(JSON.parse(body));
      res.writeHead(204).end();
    });
    const target = await listen(receiver);
    const controller = new Controller(root, () => {
      const worker = new EventEmitter();
      worker.send = () => {};
      worker.kill = () => {};
      workers.push(worker);
      return worker;
    });
    let now = new Date('2026-10-26T06:59:00Z');
    const scheduler = new Scheduler(root, controller, () => now);
    server = createApp(controller, {
      publicDir: join(__dirname, '../public'), scheduler,
      deepgramFetch: async () => {
        mark('deepgram');
        return Response.json({ results: { channels: [{ alternatives: [{ transcript: 'Review delivery.' }] }] } });
      },
      jiraFetch: async url => {
        mark('jira');
        assert.equal(new URL(url).pathname, '/rest/api/3/issue/ABC-42');
        jiraFields.push(new URL(url).searchParams.get('fields'));
        await holdJira;
        return Response.json({ key: 'ABC-42', fields: {
          summary: 'Delivery check', status: { name: 'In Progress' }, description: 'Private fixture description',
        } });
      },
      aiFetch: async (_, options) => {
        mark('summary');
        llmInputs.push(...JSON.parse(options.body).messages.map(item => item.content));
        return Response.json({ choices: [{ message: { content: 'Delivery summarized.' }, finish_reason: 'stop' }] });
      },
    });
    const base = await listen(server);
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const put = async (path, data) => {
      const response = await page.request.put(base + path, { data });
      assert.equal(response.status(), 200, await response.text());
    };
    const catalogUrl = base + '/api/schedules/automation-steps';
    const catalog = async () => (await (await page.request.get(catalogUrl)).json()).steps.map(step => step.id);
    const toggle = (id, enabled) => put('/api/plugins/' + id + '/enabled', { enabled });
    assert.deepEqual(await catalog(), ['core:deepgram', 'core:summary']);

    await page.goto(base);
    await page.getByRole('tab', { name: 'Schedule', exact: true }).click();
    await page.getByRole('button', { name: 'Add meeting', exact: true }).click();
    await page.locator('#schedule-name').fill('Automation fixture');
    await page.locator('#schedule-url').fill('https://zoom.us/j/12345678901');
    await page.locator('.weekdays label').filter({ hasText: 'Mon' }).click();
    await page.locator('#schedule-mode').selectOption('screenshots');
    const block = page.locator('#schedule-automation');
    await block.locator('summary').click();
    const picker = block.getByRole('combobox', { name: 'Available automation steps' });
    const add = name => picker.selectOption(name).then(() => block.getByRole('button', { name: 'Add step', exact: true }).click());
    await add('core:deepgram');
    await block.getByRole('switch').check();
    await page.getByRole('button', { name: 'Save meeting', exact: true }).click();
    const card = page.locator('.schedule-card').filter({ hasText: 'Automation fixture' });
    await card.getByText('Automation: Deepgram transcription', { exact: true }).waitFor();
    assert.deepEqual(scheduler.list()[0].automation, { enabled: true, steps: [{ id: 'core:deepgram' }] });

    const attempted = await page.request.put(base + '/api/schedules/' + scheduler.list()[0].id, {
      data: { automation: { enabled: true, steps: [{ id: 'screen-ocr:analyze', choice: 'jira-issue-timeline' }] } },
    });
    assert.equal(attempted.status(), 400);

    for (const id of ['screen-ocr', 'jira', 'outgoing-webhooks']) await toggle(id, true);
    assert.deepEqual(scheduler.list()[0].automation.steps, [{ id: 'core:deepgram' }]);
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await picker.locator('option[value="screen-ocr:analyze"]').waitFor({ state: 'attached' });
    assert.equal(await block.locator('li').count(), 1);
    await add('screen-ocr:analyze');
    const scenario = block.getByRole('combobox', { name: 'Scenario', exact: true });
    await scenario.selectOption('jira-issue-timeline');
    await add('core:summary');
    await add('jira:issues');
    await block.getByRole('button', { name: 'Move Fetch Jira issues up' }).click();
    await add('outgoing-webhooks:send');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await block.waitFor({ state: 'hidden' });
    const workflow = scheduler.list()[0].automation;
    assert.deepEqual(workflow.steps, [{ id: 'core:deepgram' }, { id: 'screen-ocr:analyze', choice: 'jira-issue-timeline' },
      { id: 'jira:issues' }, { id: 'core:summary' }, { id: 'outgoing-webhooks:send' }]);
    const overview = card.getByText('Automation: Deepgram transcription → Screen OCR (Jira issue timeline) → Fetch Jira issues → Generate summary → Send summary to n8n', { exact: true });
    await overview.waitFor();
    assert.equal(await overview.evaluate(line => getComputedStyle(line).whiteSpace), 'nowrap');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

    await toggle('screen-ocr', false);
    assert.ok(!(await catalog()).includes('screen-ocr:analyze'));
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await block.getByText('jira-issue-timeline · Unavailable', { exact: true }).waitFor();
    assert.equal(await picker.locator('option[value="screen-ocr:analyze"]').count(), 0);
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await block.waitFor({ state: 'hidden' });
    assert.deepEqual(scheduler.list()[0].automation, workflow);
    await toggle('screen-ocr', true);

    await put('/api/settings/deepgram', { apiKey: 'deepgram-fixture' });
    await put('/api/settings/ai', { provider: 'openai', model: 'gpt-4.1', apiKey: 'ai-fixture' });
    await put('/api/plugins/jira/connection', { baseUrl: 'https://fixture.atlassian.net', email: 'fixture@example.com', apiToken: 'jira-fixture' });
    await put('/api/plugins/outgoing-webhooks/connection', { url: target + '/webhook/fixture', token: 'n8n-fixture',
      mapping: [{ field: 'summary', key: 'summary' }] });

    const finish = (id, worker) => {
      const dir = controller.getSessionDirectory(id);
      writeFileSync(join(dir, 'audio.webm'), 'audio');
      writeFileSync(join(dir, 'shot.jpg'), 'fake');
      worker.emit('message', { type: 'done', files: [
        { id: 'audio', name: 'audio.webm', kind: 'audio', status: 'ready', bytes: 5 },
        { id: 'shot', name: 'shot.jpg', kind: 'screenshot', status: 'ready', bytes: 4 },
      ] });
      worker.emit('exit', 0);
    };
    now = new Date('2026-10-26T07:00:00Z');
    await scheduler.tick();
    const id = scheduler.list()[0].lastRun.sessionId;
    assert.equal(readFileSync(log, 'utf8'), '');
    finish(id, workers[0]);
    await page.goto(base + '/#meeting/' + id + '/recording');
    try {
      await page.getByRole('tab', { name: 'Jira', exact: true }).click();
      const fetchIssues = page.getByRole('button', { name: 'Fetch issues' });
      await page.getByRole('status').filter({ hasText: 'Fetching Jira issues' }).waitFor();
      assert.equal(await fetchIssues.isDisabled(), true);
    } finally { releaseJira(); }
    await page.getByText('Delivery check', { exact: true }).waitFor();
    await page.locator('#meeting-automation').filter({ hasText: 'Completed' }).waitFor();
    assert.deepEqual(jiraFields, ['summary,status']);
    await page.reload();
    await page.getByText('Delivery check', { exact: true }).waitFor();
    assert.deepEqual(jiraFields, ['summary,status'], 'opening saved workflow results does not fetch again');
    assert.equal(readFileSync(log, 'utf8'), 'deepgram\nocr\njira\nsummary\nn8n\n');
    const context = llmInputs.join('\n');
    for (const data of ['ABC-42', 'Delivery check', 'In Progress', 'firstSeenUnixMs', '1792998002000', 'audioStartOffsetMs', '2000', 'endEstimated']) assert.ok(context.includes(data), data);
    assert.ok(!context.includes('Private fixture description'));
    assert.deepEqual(delivered, [{ summary: 'Delivery summarized.' }]);

    await toggle('jira', false);
    now = new Date('2026-11-02T07:00:00Z');
    await scheduler.tick();
    const next = scheduler.list()[0].lastRun.sessionId;
    assert.notEqual(next, id);
    finish(next, workers[1]);
    await page.goto(base + '/#meeting/' + next + '/recording');
    await page.locator('#meeting-automation').filter({ hasText: 'Failed' }).waitFor();
    const failed = (await (await page.request.get(base + '/api/sessions/' + next)).json()).automation;
    assert.equal(failed.currentStep, 'jira:issues');
    assert.deepEqual(failed.completed, ['core:deepgram', 'screen-ocr:analyze']);
    assert.equal(readFileSync(log, 'utf8'), 'deepgram\nocr\njira\nsummary\nn8n\ndeepgram\nocr\n');
    scheduler.update(scheduler.list()[0].id, { automation: { ...workflow, enabled: false } });
    await page.getByRole('tab', { name: 'Schedule', exact: true }).click();
    await card.getByText('Automation: Off', { exact: true }).waitFor();
    await toggle('jira', true);
    // Simulate a workflow completed before the Jira list was saved separately.
    const snapshot = 'meeting-issues-' + createHash('sha256').update(id).digest('hex') + '.json';
    rmSync(join(root, 'plugins', 'jira', snapshot));
    await page.goto(base + '/#meeting/' + id + '/plugin-jira-issues');
    await page.getByText('Delivery check', { exact: true }).waitFor();
    assert.deepEqual(jiraFields, ['summary,status', 'summary,status,description']);
    assert.deepEqual(errors, []);
    console.log('AUTOMATION_BROWSER_PASS');
  } finally {
    await browser?.close();
    await close(server);
    await close(receiver);
    if (previousEngine === undefined) delete process.env.SCREEN_OCR_PYTHON;
    else process.env.SCREEN_OCR_PYTHON = previousEngine;
    rmSync(root, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
