require('tsx/cjs');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { archive, provision } = require('./issue-insights/application.ts');
const { createApp } = require('../src/server/app.ts');
const { Scheduler } = require('../src/core/scheduling/schedules.ts');

(async () => {
  const root = mkdtempSync(join(tmpdir(), 'insights-browser-'));
  const files = archive(root, 1);
  const mid = files.mids[0];
  const manifest = join(files.dirs[0], 'session.json');
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest)), meetingName: 'Product standup', botName: 'Meeting notes' }));
  const requests = [];
  let finish;
  const app = files.start({}, async (_, init) => {
    requests.push(JSON.parse(init.body));
    const content = await new Promise(resolve => { finish = resolve; });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
  const server = createApp(app.controller, { publicDir: join(__dirname, '../public'), services: app.services,
    scheduler: new Scheduler(root, app.controller) });
  let browser;
  try {
    await app.services.ready;
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL, headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(10000);
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const shot = async name => {
      if (!process.env.INSIGHTS_SCREENSHOTS) return;
      mkdirSync(process.env.INSIGHTS_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.INSIGHTS_SCREENSHOTS, name + '.png') });
    };
    const tab = name => page.getByRole('tab', { name, exact: true });
    const button = name => page.getByRole('button', { name, exact: true });
    const action = tab('Extract Issue Insights');
    const panel = page.locator('.insights-panel');
    const status = text => panel.locator('[data-status]').getByText(text, { exact: true }).waitFor();
    await page.goto(origin + '/#meeting/' + mid + '/recording');
    await tab('Recording').waitFor();
    assert.equal(await action.count(), 0);
    await app.plugins.setEnabled('jira', true);
    await provision(app, files.project);
    app.services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-key' });
    const profile = app.services.compatibleModels.save(undefined, {
      name: 'Local review model', model: 'review', baseUrl: 'https://local.invalid/v1',
    });
    await page.reload(); await action.waitFor(); await shot('meeting');
    await action.click(); await status('Not processed');
    await button('Extract Issue Insights').click();
    await status('Ready');
    await panel.getByLabel('Provider').selectOption(profile.id);
    await panel.getByText('Send to https://local.invalid/v1/chat/completions').waitFor();
    assert.equal(await panel.getByLabel('Model', { exact: true }).isEditable(), false);
    assert.equal(await panel.getByLabel('Reasoning effort').isVisible(), false);
    await panel.getByLabel('Provider').selectOption('openai');
    await panel.getByLabel('Model', { exact: true }).fill('gpt-5');
    await panel.getByLabel('Reasoning effort').selectOption('low');
    await panel.getByText(/1 candidate issue/).waitFor();
    await shot('form');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await panel.scrollIntoViewIfNeeded();
    await shot('narrow');
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.equal(requests.length, 0);
    const jiraCalls = files.jira.calls.length;
    await button('Extract').click(); await status('Processing');
    await page.waitForResponse(r => r.url().includes('/issue-insights/status') && r.ok());
    assert.equal(requests.length, 1);
    assert.equal(requests[0].reasoning_effort, 'low');
    await tab('Recording').click(); await action.click(); await status('Processing'); await shot('processing');
    finish(JSON.stringify({ observations: [{ issue: 'i1', kind: 'blocker', text: 'Needs access', certainty: 'reported', match: 'explicit', segments: [0] }] }));
    await status('Completed'); await panel.getByText(/1 observation saved · 1 linked issue/).waitFor(); await shot('completed');
    await page.reload(); await status('Completed');
    await button('Extract again').click(); await panel.getByText(/sends a new request/).waitFor();
    await shot('repeat');
    await button('Cancel').click(); await status('Completed'); assert.equal(requests.length, 1);
    await button('Extract again').click(); await button('Extract again').click();
    await page.waitForResponse(r => r.url().includes('/issue-insights/status') && r.ok());
    assert.equal(requests.length, 2);
    finish('{'); await status('Failed'); await panel.getByText(/1 observation saved/).waitFor();
    assert.equal(files.jira.calls.length, jiraCalls);
    assert.equal(app.services.ai.metadata().providers.openai.model, 'gpt-4.1');
    assert.deepEqual(errors, []);
    console.log('Issue Insights browser workflow passed.');
  } finally {
    finish?.('{"observations":[]}');
    await browser?.close();
    await new Promise(r => server.close(r));
    await app.services.close();
    rmSync(root, { force: true, recursive: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
