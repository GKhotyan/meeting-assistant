const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright');
const { Controller } = require('../dist/src/core/meetings/controller');
const { Scheduler } = require('../dist/src/core/scheduling/schedules');
const { Projects } = require('../dist/src/core/projects/projects');
const { composeServices } = require('../dist/src/server/composition');
const { createApp } = require('../dist/src/server/app');

async function run() {
  const root = mkdtempSync(join(tmpdir(), 'ma-jira-additional-'));
  const projects = new Projects(root);
  const projectId = projects.create('Product').id;
  const otherId = projects.create('Platform').id;
  const unlinkedId = projects.create('Unlinked').id;
  const dir = join(root, 'recordings', 'daily');
  mkdirSync(dir, { recursive: true });
  const screenshot = { id: 'screenshot-000000', name: 'shot.jpg', kind: 'screenshot', status: 'ready', bytes: 4 };
  writeFileSync(join(dir, 'session.json'), JSON.stringify({ id: 'daily', projectId, status: 'completed',
    meetingName: 'Product sync', botName: 'Assistant', createdAt: '2025-01-01T10:00:00Z', files: [screenshot] }));
  writeFileSync(join(dir, screenshot.name), Buffer.from([255, 216, 255, 217]));
  const text = 'We reviewed PIM-42 and PIM-43.';
  writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', transcript: {
    audioFileId: 'audio', audioFile: 'audio.webm', language: 'en', diarize: true, model: 'nova-3',
    createdAt: '2025-01-01', text, segments: [{ start: 0, end: 10, text, speaker: 0 }],
  } }));
  const screenDir = join(root, 'plugins', 'ai-screen-analysis');
  mkdirSync(screenDir, { recursive: true });
  writeFileSync(join(screenDir, 'jira-issue-keys-' + createHash('sha256').update('daily').digest('hex') + '.json'),
    JSON.stringify({ status: 'completed', result: { provider: 'openai', name: 'OpenAI', model: 'test',
      screenshots: 1, requests: 1, detections: ['PIM-42', 'PIM-44'].map(issueKey => ({ issueKey, frames: [{ number: 1 }] })) } }));
  const worker = Object.assign(new EventEmitter(), { send() {}, kill() {} });
  const controller = new Controller(root, () => worker);
  const scheduler = new Scheduler(root, controller);
  const calls = [], errors = [];
  const project = { id: '27', key: 'PIM', name: 'Product' };
  const other = { id: '28', key: 'PLAT', name: 'Platform' };
  const status = { id: '106', name: 'In development' };
  const statuses = [status, { id: '101', name: 'Code review' }, ...Array.from({ length: 12 }, (_, i) => ({
    id: String(200 + i), name: 'Workflow status ' + (i + 1),
  }))];
  const summary = id => id === 42 ? 'Support importing variants from an existing catalog without losing custom inventory and fulfillment details' : 'Product task ' + id;
  const card = id => ({ id: String(id), key: 'PIM-' + id, fields: {
    summary: summary(id), project, status, issuetype: { name: 'Task' }, description: 'Example description',
  } });
  let failStatuses = false, failCards = false, failOne = true, count = 24, shift = 0, modelCalls = 0;
  const services = composeServices(controller, { schedules: () => scheduler.list(), aiFetch: async () => {
    modelCalls++;
    throw Error('Unexpected model request');
  }, jiraFetch: async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith('/statuses')) {
      if (failStatuses) return new Response('Fixture failure', { status: 503 });
      if (path.includes('/28/')) return Response.json([{ id: '1', name: 'Task', statuses: [{ id: '501', name: 'Platform testing with a long workflow status name' }] }]);
      return Response.json([{ id: '1', name: 'Task', statuses }, { id: '2', name: 'Bug',
        statuses: [{ id: '108', name: 'In development' }] }]);
    }
    if (path.endsWith('/search/jql')) {
      assert.equal(init.method, 'POST');
      const body = JSON.parse(init.body);
      assert.match(body.jql, /^project = 27 AND /);
      return Response.json({ isLast: true, issues: Array.from({ length: Math.min(count, body.maxResults) },
        (_, i) => card(42 + i + shift)) });
    }
    const issue = /\/issue\/PIM-(\d+)$/.exec(path);
    if (issue) {
      const id = Number(issue[1]);
      if (failCards || failOne && id === 43) return new Response('Fixture failure', { status: 503 });
      return Response.json(card(id));
    }
    return Response.json(/\/(28|PLAT)$/.test(path) ? other : project);
  } });
  let server, browser;
  try {
    await services.ready;
    await services.plugins.setEnabled('jira', true);
    await services.plugins.route('jira', 'connection', '', 'PUT', async () => ({
      baseUrl: 'https://fixture.atlassian.net', email: 'test@example.invalid', apiToken: 'test-token',
    }));
    for (const [id, key] of [[projectId, 'PIM'], [otherId, 'PLAT']])
      await services.plugins.route('jira', 'project-link', '', 'PUT', async () => ({ projectId: id, key }));
    server = createApp(controller, { publicDir: join(__dirname, '../public'), scheduler, services });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL, args: ['--no-sandbox'] });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(8000);
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    const shot = async (name, selector) => {
      const folder = process.env.JIRA_UX_SCREENSHOTS;
      if (!folder) return;
      mkdirSync(folder, { recursive: true });
      await page.locator(selector).evaluate((el, name) => el.scrollIntoView({ block: name === '08-narrow' ? 'start' : 'center' }), name);
      await page.screenshot({ path: join(folder, name + '.png') });
    };
    const add = page.locator('#add-schedule');
    const form = page.locator('#schedule-form');
    const select = page.locator('#schedule-project');
    const enabled = page.getByLabel('Include additional Jira issues');
    const button = name => page.getByRole('button', { name, exact: true });
    const toggleDetails = title => page.getByText(title, { exact: true });
    const scheduleUrl = base + '/#schedule';
    const jiraUrl = meeting => base + '/#meeting/' + meeting + '/plugin-jira-issues';
    const statusesLoaded = () => calls.filter(path => path.endsWith('/statuses')).length;
    const searches = () => calls.filter(path => path.endsWith('/search/jql')).length;
    const save = async () => {
      await page.locator('#save-schedule').click();
      await form.waitFor({ state: 'hidden' });
    };
    const create = async title => {
      await page.goto(scheduleUrl);
      await add.click();
      await page.locator('#schedule-name').fill(title);
      await page.locator('#schedule-url').fill('https://zoom.us/j/12345678901');
      await page.getByText('Mon', { exact: true }).click();
      await select.selectOption(projectId);
    };
    const edit = async rule => {
      await page.goto(scheduleUrl + '/' + rule.id);
      await form.waitFor();
      await page.locator('#schedule-jira-fields .jira-additional-fields').waitFor();
    };
    const advanced = () => toggleDetails('Advanced settings').click();

    await create('Weekly without Jira candidates');
    assert.equal(await enabled.isChecked(), false);
    await shot('01-schedule-off', '#schedule-jira');
    await save();
    assert.equal(statusesLoaded(), 0);
    assert.equal(scheduler.list()[0].jiraAdditional, undefined);

    await create('Product daily');
    await enabled.check();
    await page.getByLabel('In development (Task)', { exact: true }).check();
    await page.getByLabel('Code review', { exact: true }).check();
    await page.getByLabel('Find a status').fill('Bug');
    await page.getByLabel('In development (Bug)', { exact: true }).check();
    await page.getByLabel('Use in Meeting Summary').check();
    await page.getByLabel('Use in Issue Insights').check();
    assert.equal(statusesLoaded(), 1);
    await toggleDetails('Statuses').click();
    await page.getByText('3 statuses · Summary and Issue Insights', { exact: true }).waitFor();
    await shot('02-schedule-statuses', '#schedule-jira');
    await save();
    const daily = scheduler.list().find(rule => rule.name === 'Product daily');
    assert.deepEqual(daily.jiraAdditional.statusIds, ['106', '101', '108']);

    await edit(daily);
    assert.equal(statusesLoaded(), 1, 'opening an existing schedule does not query Jira');
    failStatuses = true;
    await toggleDetails('Statuses').click();
    await page.getByText(/Could not load Jira statuses/).waitFor();
    await page.getByText('3 saved statuses', { exact: true }).waitFor();
    await save();
    assert.deepEqual(scheduler.list().find(rule => rule.id === daily.id).jiraAdditional.statusIds, ['106', '101', '108']);
    await edit(daily);
    await toggleDetails('Statuses').click();
    await page.getByText(/Could not load Jira statuses/).waitFor();
    failStatuses = false;
    const retired = statuses.splice(1, 1)[0];
    await button('Try again').click();
    await page.getByLabel('Unavailable status', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Unavailable status', { exact: true }).isChecked(), true);
    statuses.splice(1, 0, retired);
    await page.locator('#cancel-schedule').click();
    await edit(daily);
    await toggleDetails('Statuses').click();
    await page.getByLabel('Code review', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Code review', { exact: true }).isChecked(), true);
    await select.selectOption(unlinkedId);
    await page.getByText(/link this project to Jira first/).waitFor();
    await select.selectOption(otherId);
    const platform = page.getByLabel('Platform testing with a long workflow status name', { exact: true });
    await platform.waitFor();
    assert.equal(await platform.isChecked(), false);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.locator('#schedule-jira').evaluate(el =>
      el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1));
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.equal(await page.getByLabel('Code review', { exact: true }).count(), 0);
    await select.selectOption(projectId);
    await page.getByLabel('Code review', { exact: true }).waitFor();
    assert.equal(await page.getByLabel('Code review', { exact: true }).isChecked(), false);
    await page.locator('#cancel-schedule').click();

    await create('Product planning');
    await enabled.check();
    await advanced();
    await page.getByLabel('Issue selection').selectOption('jql');
    await page.getByLabel('Custom JQL').fill('status IN ("In development", "Code review")');
    await page.getByLabel('Use in Issue Insights').check();
    await button('Check query').click();
    await page.getByText(/Query accepted/).waitFor();
    await shot('03-schedule-jql', '#schedule-jira');
    await save();
    assert.equal(scheduler.list().find(rule => rule.name === 'Product planning').jiraAdditional.mode, 'jql');

    const before = calls.length;
    await page.goto(jiraUrl('daily'));
    await page.reload();
    await page.getByText('Not configured', { exact: true }).waitFor();
    assert.equal(calls.length, before, 'opening a historical meeting uses local data only');
    const fetch = button('Fetch issues');
    await fetch.evaluate(el => { el.click(); el.click(); });
    await page.getByText('1 of 2 issues loaded', { exact: true }).waitFor();
    await page.getByText('2 issues loaded', { exact: true }).waitFor();
    assert.equal(calls.slice(before).filter(path => path.endsWith('/PIM-42')).length, 1);
    assert.equal(await page.getByRole('link', { name: 'PIM-42', exact: true }).count(), 1);
    await page.getByText('Transcript · Screen analysis', { exact: true }).waitFor();
    await shot('07-partial', '.jira-meeting');
    failOne = false;
    await fetch.click();
    await page.getByRole('link', { name: 'PIM-43', exact: true }).waitFor();
    await shot('05-multiple-sources', '.jira-meeting');
    failCards = true;
    await fetch.click();
    await page.getByText(/Could not load issues.*kept/).first().waitFor();
    assert.equal(await page.getByRole('link', { name: 'PIM-43', exact: true }).count(), 1);
    failCards = false;
    await fetch.click();
    await page.locator('.jira-source-rows > div').filter({ hasText: 'Transcript' }).getByText('2 issues loaded').waitFor();

    const originals = JSON.stringify(scheduler.list());
    await button('Settings').click();
    await page.getByText(/The current schedule filter is not applied/).waitFor();
    await advanced();
    await page.getByLabel('Issue selection').selectOption('jql');
    await page.getByLabel('Custom JQL').fill('status IN ("In development", "Code review")');
    await page.getByLabel('Use in Meeting Summary').check();
    await shot('06-manual-settings', '.jira-meeting-settings');
    const beforeManual = searches();
    await button('Fetch current issues').click();
    await page.getByText(/24 issues loaded.*Updated manually/).waitFor();
    assert.equal(searches(), beforeManual + 1);
    assert.equal(JSON.stringify(scheduler.list()), originals);
    const group = page.locator('.jira-candidates');
    assert.equal(await group.getAttribute('open'), null);
    await group.locator('summary').first().click();
    await page.getByRole('link', { name: 'PIM-65', exact: true }).waitFor();
    await button('Settings').click();
    await shot('04-loaded-issues', '.jira-source-rows');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.locator('.jira-meeting').evaluate(el =>
      el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1));
    await shot('08-narrow', '.jira-meeting h3');
    await page.setViewportSize({ width: 1280, height: 900 });

    count = 2;
    const launch = { botName: 'Assistant', meetingUrl: 'https://zoom.us/j/12345678901' };
    const { id } = await controller.startSession(launch, daily.id);
    worker.emit('message', { type: 'status', status: 'recording' });
    await controller.events.dispatch({ type: 'meeting.started', meetingId: id, occurredAt: new Date().toISOString() });
    const additional = () => services.plugins.route('jira', 'additional', id);
    for (let i = 0; i < 100 && !(await additional()).start; i++) await delay(10);
    worker.emit('message', { type: 'done' });
    worker.emit('exit', 0);
    const start = await additional();
    await page.goto(jiraUrl(id));
    await page.getByText(/2 issues loaded.*Loaded at meeting start/).waitFor();
    const atStart = searches();
    assert.equal(await fetch.count(), 0);
    await button('Settings').click();
    await page.getByText('3 statuses · Summary and Issue Insights', { exact: true }).waitFor();
    assert.equal(searches(), atStart);
    shift = 24;
    await button('Fetch current issues').click();
    await page.getByText(/2 issues loaded.*Updated manually/).waitFor();
    assert.equal((await additional()).start.fingerprint, start.start.fingerprint);
    await button('Use issues from meeting start').click();
    await page.getByText(/2 issues loaded.*Loaded at meeting start/).waitFor();
    assert.equal((await additional()).issues[0].key, 'PIM-42');
    assert.equal(searches(), atStart + 1);
    assert.equal(modelCalls, 0);
    assert.deepEqual(errors, []);
    console.log('Jira schedules, combined and historical Jira fetches passed at 1280 × 900 and 390 × 844.');
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await services.close();
    rmSync(root, { force: true, recursive: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
