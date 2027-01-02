const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { chromium } = require('playwright');
const { Controller } = require('../dist/src/core/meetings/controller');
const { Scheduler } = require('../dist/src/core/scheduling/schedules');
const { createApp } = require('../dist/src/server/app');
const { composeServices } = require('../dist/src/server/composition');

(async () => {
  const root = mkdtempSync(join(tmpdir(), 'schedule-ai-'));
  const worker = Object.assign(new EventEmitter(), { send() {}, kill() {} });
  const controller = new Controller(root, () => worker);
  let now = new Date('2026-10-26T06:59:00Z');
  const scheduler = new Scheduler(root, controller, () => now);
  const calls = [];
  const services = composeServices(controller, {
    schedules: () => scheduler.list(),
    aiFetch: async (_, init) => {
      calls.push(JSON.parse(init.body));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'The team agreed to review the release on Friday.' } }] });
    },
    jiraFetch: async () => assert.fail('Unexpected Jira request'),
  });
  const server = createApp(controller, { publicDir: join(__dirname, '../public'), scheduler, services });
  let browser;
  try {
    await services.ready;
    await services.plugins.setEnabled('issue-insights', true);
    services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-secret' });
    services.ai.save({ provider: 'zai', model: 'glm-5.4', apiKey: 'other-secret', activate: false });
    const settings = services.ai.metadata();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL });
    const desktop = { width: 1280, height: 900 }, mobile = { width: 390, height: 844 };
    const page = await browser.newPage({ viewport: desktop });
    page.setDefaultTimeout(8000);
    const errors = [], insights = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (r.url().includes('/api/plugins/issue-insights/')) insights.push(r.url()); });
    const el = id => page.locator('#' + id);
    const select = (id, value) => el(id).selectOption(value);
    const shot = async (id, name) => {
      await el(id).evaluate(e => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (process.env.AI_SCREENSHOTS) await page.screenshot({ path: join(process.env.AI_SCREENSHOTS, name + '.png') });
    };
    await page.goto(base + '/#schedule');
    await el('add-schedule').click();
    await el('schedule-name').fill('Product standup');
    await el('schedule-url').fill('https://zoom.us/j/12345678901');
    await page.locator('.weekdays label').first().click();
    const toggle = page.locator('#schedule-ai > summary');
    await shot('schedule-ai', 'compact');
    await toggle.click();
    await el('schedule-insights-provider').waitFor();
    await shot('schedule-ai', 'global');
    await select('schedule-summary-provider', 'openai');
    await select('schedule-summary-model-preset', 'gpt-5-mini');
    await select('schedule-summary-effort', 'high');
    await select('schedule-insights-provider', 'zai');
    await select('schedule-insights-model-preset', 'glm-5.3-flash');
    await select('schedule-insights-effort', 'low');
    await shot('schedule-ai', 'custom');
    await page.setViewportSize(mobile);
    await shot('schedule-ai', 'schedule-mobile');
    await page.setViewportSize(desktop);
    const save = async () => {
      await el('save-schedule').click();
      await page.locator('.schedule-card').waitFor();
    };
    await save();
    const [rule] = scheduler.list();
    assert.deepEqual(rule.summaryModel, { provider: 'openai', model: 'gpt-5-mini', effort: 'high' });
    assert.deepEqual(rule.issueInsightsModel, { provider: 'zai', model: 'glm-5.3-flash', effort: 'low' });
    assert.ok(!rule.automation?.enabled);
    await services.plugins.setEnabled('issue-insights', false);
    const edit = async () => {
      await page.reload();
      await page.locator('.schedule-card').getByRole('button', { name: 'Edit', exact: true }).click();
      await el('schedule-summary-provider').waitFor();
    };
    await edit();
    assert.equal(await el('schedule-insights-picker').isVisible(), false);
    await el('schedule-name').fill('Product daily');
    await save();
    assert.deepEqual(scheduler.list()[0].issueInsightsModel, rule.issueInsightsModel);
    assert.deepEqual(insights, []);
    await services.plugins.setEnabled('issue-insights', true);
    await edit();
    await el('schedule-insights-effort').waitFor();
    assert.equal(await el('schedule-insights-effort').inputValue(), 'low');
    await el('cancel-schedule').click();
    now = new Date('2026-10-26T07:00:10Z');
    await scheduler.tick();
    const id = scheduler.list()[0].lastRun.sessionId;
    const dir = controller.getSessionDirectory(id);
    worker.emit('message', { type: 'status', status: 'recording' });
    worker.emit('message', { type: 'done', files: [] });
    worker.emit('exit', 0);
    writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', transcript: {
      audioFile: 'audio.webm', audioFileId: 'audio', model: 'nova-3', language: 'en', diarize: false,
      createdAt: now.toISOString(), text: 'Let us review the release on Friday.', segments: [],
    } }));
    scheduler.update(rule.id, { summaryModel: null, issueInsightsModel: null });
    const restored = new Controller(root, () => assert.fail('Unexpected recording')).getSession(id);
    assert.deepEqual(restored.issueInsightsModel, rule.issueInsightsModel);
    assert.deepEqual(restored.summaryModel, rule.summaryModel);
    for (const file of [join(root, 'schedules.json'), join(dir, 'session.json')])
      assert.doesNotMatch(readFileSync(file, 'utf8'), /secret|apiKey/);
    await page.goto(base + '/#meeting/' + id + '/summary');
    await el('summary-provider').filter({ hasText: 'gpt-5-mini' }).waitFor();
    await shot('summary-submit', 'summary');
    assert.equal(calls.length, 0);
    await el('summary-submit').click();
    await el('summary-meta').filter({ hasText: 'gpt-5-mini' }).waitFor();
    assert.equal(calls[0].reasoning_effort, 'high');
    await el('summary-choose').click();
    await select('summary-run-provider', 'zai');
    await select('summary-run-effort', 'low');
    await el('summary-provider').filter({ hasText: 'Reasoning: low' }).waitFor();
    await shot('summary-options', 'override');
    await page.setViewportSize(mobile);
    await shot('summary-options', 'summary-mobile');
    page.once('dialog', d => d.accept());
    await el('summary-submit').click();
    await el('summary-meta').filter({ hasText: 'glm-5.4' }).waitFor();
    await el('summary-provider').filter({ hasText: 'gpt-5-mini' }).waitFor();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].model, 'glm-5.4');
    assert.equal(calls[1].reasoning_effort, 'low');
    assert.deepEqual(services.ai.metadata(), settings);
    assert.equal(scheduler.list()[0].summaryModel, null);
    assert.deepEqual(errors, []);
    console.log('Schedule AI processing and one-run summary passed.');
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
    await services.close();
    rmSync(root, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
