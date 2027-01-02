const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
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
  const summaryWithUpdates = 'Delivery summarized.\n\n## ABC-42 — Delivery\n**Jira additions:**\nRecord the delivery decision. <review>';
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
      jiraFetch: async (url, options) => {
        mark('jira');
        assert.equal(options?.method ?? 'GET', 'GET');
        assert.equal(new URL(url).pathname, '/rest/api/3/issue/ABC-42');
        jiraFields.push(new URL(url).searchParams.get('fields'));
        await holdJira;
        return Response.json({ key: 'ABC-42', fields: {
          summary: 'Delivery check', status: { name: 'In Progress' }, description: 'Private fixture description',
        } });
      },
      aiFetch: async (url, options) => {
        const request = JSON.parse(options.body);
        if (request.messages.some(item => Array.isArray(item.content))) {
          mark('vision');
          assert.equal(request.model, 'glm-5.3-flash');
          assert.deepEqual(request.response_format, { type: 'json_object' });
          return Response.json({ choices: [{ message: {
            content: '{"addressBarKey":"ABC-44","issueHeaderKey":null}',
          }, finish_reason: 'stop' }] });
        }
        assert.equal(new URL(url).hostname, 'api.z.ai');
        assert.equal(request.model, 'glm-5.3-flashx');
        assert.equal(request.reasoning_effort, 'low');
        const content = request.messages[0].content.includes('Jira additions') ? summaryWithUpdates : 'Delivery summarized.';
        mark('summary');
        llmInputs.push(...request.messages.map(item => item.content));
        return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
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
    const plannedId = 'jira:prepare-issue-updates';
    const planned = (await (await page.request.get(catalogUrl)).json()).steps.find(step => step.id === plannedId);
    assert.equal(planned.planned, true);
    assert.deepEqual(planned.choices.map(({ id }) => id), ['comment', 'custom-field']);
    const blocked = await page.request.put(base + '/api/schedules/' + scheduler.list()[0].id, {
      data: { automation: { enabled: true, steps: [{ id: plannedId, choice: 'comment' }] } },
    });
    assert.equal(blocked.status(), 400);
    assert.deepEqual(scheduler.list()[0].automation.steps, [{ id: 'core:deepgram' }]);
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await picker.locator('option[value="screen-ocr:analyze"]').waitFor({ state: 'attached' });
    const plannedOption = picker.locator('option[value="' + plannedId + '"]');
    assert.equal(await plannedOption.textContent(), 'Prepare Jira updates (planned)');
    assert.equal(await plannedOption.isDisabled(), true);
    assert.equal(await block.locator('li').count(), 1);
    await add('screen-ocr:analyze');
    const scenario = block.getByRole('combobox', { name: 'Scenario', exact: true });
    await scenario.selectOption('jira-issue-timeline');
    await add('core:summary');
    await add('jira:issues');
    await block.getByRole('button', { name: 'Move Fetch Jira issues from screenshots up' }).click();
    await add('outgoing-webhooks:send');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await block.waitFor({ state: 'hidden' });
    const workflow = scheduler.list()[0].automation;
    assert.deepEqual(workflow.steps, [{ id: 'core:deepgram' }, { id: 'screen-ocr:analyze', choice: 'jira-issue-timeline' },
      { id: 'jira:issues' }, { id: 'core:summary' }, { id: 'outgoing-webhooks:send' }]);
    const overview = card.getByText('Automation: Deepgram transcription → Screen OCR (Jira issue timeline) → Fetch Jira issues from screenshots → Generate summary → Send summary to n8n', { exact: true });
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
    await put('/api/settings/ai', { provider: 'zai', model: 'glm-4.7', apiKey: 'fixture-zai', activate: false });
    await put('/api/schedules/' + scheduler.list()[0].id, { summaryModel: { provider: 'zai', model: 'glm-5.3-flashx', effort: 'low' } });
    await put('/api/plugins/jira/connection', { baseUrl: 'https://fixture.atlassian.net', email: 'fixture@example.com', apiToken: 'jira-fixture' });
    await put('/api/plugins/outgoing-webhooks/connection', { url: target + '/webhook/fixture', token: 'n8n-fixture',
      mapping: [{ field: 'summary', key: 'summary' }, { field: 'model', key: 'model' }] });
    await toggle('ai-screen-analysis', true);

    const tabs = page.getByRole('tablist', { name: 'Meeting information' });
    const tabWeights = () => tabs.getByRole('tab').evaluateAll(elements => elements
      .map(element => [element.textContent, Number(getComputedStyle(element).fontWeight)]));
    const finish = (id, worker, screenshot = Buffer.from('fake')) => {
      const dir = controller.getSessionDirectory(id);
      writeFileSync(join(dir, 'audio.webm'), 'audio');
      writeFileSync(join(dir, 'shot.jpg'), screenshot);
      writeFileSync(join(dir, 'shot.jpg.json'), JSON.stringify({ capturedAtMs: now.getTime() + 2000, audioOffsetMs: 2000 }));
      worker.emit('message', { type: 'status', status: 'recording' });
      worker.emit('message', { type: 'done', files: [
        { id: 'audio', name: 'audio.webm', kind: 'audio', status: 'ready', bytes: 5 },
        { id: 'shot', name: 'shot.jpg', kind: 'screenshot', status: 'ready', bytes: screenshot.length },
      ] });
      worker.emit('exit', 0);
    };
    now = new Date('2026-10-26T07:00:00Z');
    await scheduler.tick();
    const id = scheduler.list()[0].lastRun.sessionId;
    assert.equal(readFileSync(log, 'utf8'), '');
    finish(id, workers[0]);
    await page.goto(base + '/#meeting/' + id + '/recording');
    const fetchIssues = page.getByRole('button', { name: 'Fetch issues' });
    const ocrSource = page.locator('.jira-source-rows > div').filter({ has: page.getByText('Screen OCR', { exact: true }) });
    try {
      await page.getByRole('tab', { name: 'Jira', exact: true }).click();
      await ocrSource.getByText('Loading…', { exact: true }).waitFor();
      assert.equal(await fetchIssues.isDisabled(), true);
      assert.equal((await tabWeights()).find(([title]) => title === 'Summary')[1], 750, 'Pending workflow steps are highlighted');
    } finally { releaseJira(); }
    await page.getByText('Delivery check', { exact: true }).waitFor();
    await page.locator('#meeting-automation').filter({ hasText: 'Completed' }).waitFor();
    assert.deepEqual(await tabWeights(), [
      ['Recording', 400], ['Transcription', 750], ['OCR', 750], ['AI Screen Analysis', 400],
      ['Jira', 750], ['Summary', 750], ['Prepare Jira updates', 400], ['Webhook', 750],
    ]);
    const prepare = page.getByRole('button', { name: 'Prepare updates', exact: true });
    const prepareTab = tabs.getByRole('tab', { name: 'Prepare Jira updates', exact: true });
    assert.equal(await prepare.isVisible(), false);
    await prepareTab.click();
    const draftText = page.getByRole('tabpanel', { name: 'Prepare Jira updates' })
      .getByText('Record the delivery decision. <review>', { exact: true });
    await draftText.waitFor();
    assert.equal(await prepare.isVisible(), false);
    assert.equal(await draftText.locator('review').count(), 0);
    await page.reload();
    await draftText.waitFor();
    assert.equal(llmInputs.length, 2, 'The same summary request prepares the Jira draft');
    await tabs.getByRole('tab', { name: 'Summary', exact: true }).press('ArrowRight');
    await page.waitForURL('**/plugin-jira-prepare-updates');
    await prepareTab.press('ArrowRight');
    await page.waitForURL('**/plugin-outgoing-webhooks-delivery');
    assert.deepEqual(jiraFields, ['summary,status,description']);
    await page.reload();
    await tabs.getByRole('tab', { name: 'Jira', exact: true }).click();
    await page.getByText('Delivery check', { exact: true }).waitFor();
    assert.deepEqual(jiraFields, ['summary,status,description'], 'opening saved workflow results does not fetch again');
    assert.equal(readFileSync(log, 'utf8'), 'deepgram\nocr\njira\nsummary\nn8n\n');
    const context = llmInputs.join('\n');
    for (const data of ['ABC-42', 'Delivery check', 'In Progress', 'Private fixture description', 'firstSeenUnixMs', '1792998002000', 'audioStartOffsetMs', '2000', 'endEstimated']) assert.ok(context.includes(data), data);
    assert.equal(context.split('Private fixture description').length - 1, 1, 'cached Jira details are included once');
    assert.deepEqual(delivered, [{ summary: summaryWithUpdates, model: 'glm-5.3-flashx' }]);

    await toggle('jira', false);
    now = new Date('2026-11-02T07:00:00Z');
    await scheduler.tick();
    const next = scheduler.list()[0].lastRun.sessionId;
    assert.notEqual(next, id);
    finish(next, workers[1]);
    await page.goto(base + '/#meeting/' + next + '/recording');
    await page.locator('#meeting-automation').filter({ hasText: 'Failed · Fetch Jira issues from screenshots' }).waitFor();
    const failed = (await (await page.request.get(base + '/api/sessions/' + next)).json()).automation;
    assert.equal(failed.currentStep, 'jira:issues');
    assert.deepEqual(failed.completed, ['core:deepgram', 'screen-ocr:analyze']);
    assert.equal((await tabWeights()).find(([title]) => title === 'Summary')[1], 750);
    assert.equal(readFileSync(log, 'utf8'), 'deepgram\nocr\njira\nsummary\nn8n\ndeepgram\nocr\n');
    scheduler.update(scheduler.list()[0].id, { automation: { ...workflow, enabled: false } });
    await page.getByRole('tab', { name: 'Schedule', exact: true }).click();
    await card.getByText('Automation: Off', { exact: true }).waitFor();
    await toggle('jira', true);
    // Simulate a workflow completed before the Jira list was saved separately.
    const snapshot = 'meeting-issues-' + createHash('sha256').update(id).digest('hex') + '.json';
    rmSync(join(root, 'plugins', 'jira', snapshot));
    await page.goto(base + '/#meeting/' + id + '/plugin-jira-issues');
    await ocrSource.getByText('1 issue detected', { exact: true }).waitFor();
    assert.deepEqual(jiraFields, ['summary,status,description'], 'opening a meeting without a saved Jira list uses local data');
    await fetchIssues.click();
    await page.getByText('Delivery check', { exact: true }).waitFor();
    assert.deepEqual(jiraFields, ['summary,status,description', 'summary,status,description']);

    assert.ok((await catalog()).includes('ai-screen-analysis:analyze'));
    await put('/api/settings/ai', { provider: 'zai', model: 'glm-5.3-flash', apiKey: 'vision-fixture', activate: false });
    const modelPath = '/api/plugins/ai-screen-analysis/model';
    const vision = (await (await page.request.get(base + modelPath)).json()).models.find(model => model.id === 'zai' && model.model === 'glm-5.3-flash');
    await put(modelPath, { provider: vision.id, selection: vision.selection });
    await page.goto(base + '/#schedule');
    await card.getByText('Automation: Off', { exact: true }).waitFor();
    await card.getByRole('button', { name: 'Edit', exact: true }).click();
    if (!(await picker.isVisible())) await block.locator('summary').click();
    for (const step of ['Screen OCR', 'Fetch Jira issues from screenshots', 'Send summary to n8n'])
      await block.getByRole('button', { name: 'Remove ' + step, exact: true }).click();
    await add('ai-screen-analysis:analyze');
    assert.equal(await scenario.inputValue(), 'jira-issue-keys');
    await block.getByRole('button', { name: 'Move AI Screen Analysis up' }).click();
    await block.getByRole('switch').check();
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await card.getByText('Automation: Deepgram transcription → AI Screen Analysis (Extract Jira issue keys) → Generate summary', { exact: true }).waitFor();
    assert.ok(!readFileSync(log, 'utf8').includes('vision'), 'saving the schedule never starts vision analysis');
    now = new Date('2026-11-09T07:00:00Z');
    await scheduler.tick();
    const visionMeeting = scheduler.list()[0].lastRun.sessionId;
    const screenshot = execFileSync(process.env.FFMPEG || 'ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=32x32', '-frames:v', '1',
      '-threads', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
    ]);
    finish(visionMeeting, workers[2], screenshot);
    const visionMeetingUrl = base + '/api/sessions/' + visionMeeting;
    let releaseMeeting;
    const holdMeeting = new Promise(resolve => { releaseMeeting = resolve; });
    await page.route(visionMeetingUrl, async route => {
      await holdMeeting;
      await route.continue();
    }, { times: 1 });
    const requested = page.waitForRequest(visionMeetingUrl);
    const automationStatus = page.locator('#meeting-automation');
    try {
      await page.goto(base + '/#meeting/' + visionMeeting + '/recording');
      await requested;
      assert.equal(await automationStatus.isVisible(), false, 'the previous meeting status must be hidden while the new meeting loads');
    } finally { releaseMeeting(); }
    const finishedStatus = automationStatus.filter({ hasText: /^Automation · (Completed|Failed|Interrupted)(?: · |$)/ });
    await finishedStatus.waitFor();
    assert.equal(await finishedStatus.textContent(), 'Automation · Completed');
    const history = page.locator('#automation-history');
    assert.equal(await history.evaluate(element => element.open), false);
    await history.getByText('Automation history', { exact: true }).click();
    const rows = await history.locator('li').allTextContents();
    assert.equal(rows.length, 3);
    assert.match(rows[0], /Completed.*deepgram.*nova-3/);
    assert.match(rows[1], /AI Screen Analysis \(Extract Jira issue keys\).*Completed.*zai.*glm-5.3-flash.*Instructions/);
    assert.match(rows[2], /Completed.*zai.*glm-5.3-flashx.*low/);
    const dateFormat = await page.locator('#meeting-date').evaluate(time => ({
      value: time.textContent, expected: new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(time.dateTime)),
    }));
    assert.equal(dateFormat.value, dateFormat.expected);
    assert.ok(await history.locator('time').evaluateAll(times => times.length > 0 && times.every(time =>
      time.textContent === new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(time.dateTime)))));
    const technical = history.getByText('Technical details', { exact: true }).first();
    await technical.press('Enter');
    await history.getByText('nova-3', { exact: true }).waitFor();
    const weights = new Map(await tabWeights());
    assert.equal(weights.get('AI Screen Analysis'), 750);
    assert.equal(weights.get('OCR'), 400);
    assert.ok(readFileSync(log, 'utf8').endsWith('deepgram\nvision\nsummary\n'));
    assert.match(llmInputs.at(-1), /ABC-44.*audioStartOffsetMs/);
    const analysis = await (await page.request.get(base + '/api/plugins/ai-screen-analysis/jira-issue-keys?meetingId=' + visionMeeting)).json();
    assert.equal(analysis.result.model, 'glm-5.3-flash');
    await toggle('ai-screen-analysis', false);
    assert.ok(!(await catalog()).includes('ai-screen-analysis:analyze'));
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
