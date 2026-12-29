require('tsx/cjs');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { issueRows, saveReview } = require('./issue-insights/meeting-view-fixture.ts');
const { archive, provision } = require('./issue-insights/application.ts');
const { createApp } = require('../src/server/app.ts');
const { Scheduler } = require('../src/core/scheduling/schedules.ts');

(async () => {
  const root = mkdtempSync(join(tmpdir(), 'insights-browser-'));
  const files = archive(root, 5);
  files.jira.rows.push(...issueRows());
  const mid = files.mids[0];
  const manifest = join(files.dirs[0], 'session.json');
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest)), meetingName: 'Product standup', botName: 'Meeting notes',
    issueInsightsModel: { provider: 'zai', model: 'glm-5.3-flash', effort: 'low' },
    summaryModel: { provider: 'openai', model: 'gpt-5-mini', effort: 'high' } }));
  const transcriptFile = join(files.dirs[0], 'transcription.json');
  const manual = JSON.parse(readFileSync(transcriptFile, 'utf8'));
  manual.transcript.text = manual.transcript.segments[0].text = 'PIM-1234 needs access.';
  writeFileSync(transcriptFile, JSON.stringify(manual));
  for (const [i, name] of [[1, 'Workspace review'], [2, 'Meeting with no issue observations'], [3, 'Unlinked action review']]) {
    const file = join(files.dirs[i], 'session.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), meetingName: name, projectId: files.project }));
  }
  const dailyFile = join(files.dirs[4], 'session.json');
  writeFileSync(dailyFile, JSON.stringify({ ...JSON.parse(readFileSync(dailyFile)), meetingName: 'PIM Daily', projectId: files.other }));
  const dailyQuote = 'MC-4324 needs access.';
  manual.transcript.text = manual.transcript.segments[0].text = dailyQuote;
  writeFileSync(join(files.dirs[4], 'transcription.json'), JSON.stringify(manual));
  const requests = [];
  let dailyCalls = 0;
  let finish;
  const app = files.start({}, async (_, init) => {
    if (init.body.includes('MC-4324')) {
      dailyCalls++;
      const content = JSON.stringify({ observations: [{ issue: 'i1', kind: 'blocker', text: 'Waiting for access.',
        certainty: 'reported', match: 'explicit', segments: [0] }] });
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    }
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
      const viewShots = ['multiple-issues', 'evidence', 'unlinked', 'narrow-observations', 'empty', 'outdated'];
      const folder = viewShots.includes(name) ? process.env.INSIGHTS_OBSERVATION_SCREENSHOTS : process.env.INSIGHTS_SCREENSHOTS;
      if (!folder) return;
      mkdirSync(folder, { recursive: true });
      await page.screenshot({ path: join(folder, name + '.png') });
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
    files.jira.override = ({ path }) => path === 'project/MC' ? Response.json({ id: '27', key: 'MC', name: 'MC' }) :
      path === 'issue/MC-4324' ? Response.json({ id: '99001', key: 'MC-4324', fields: {
        project: { id: '27' }, summary: 'Import options' } }) : undefined;
    await app.plugins.route('jira', 'project-link', '', 'PUT', async () => ({ projectId: files.other, key: 'MC' }));
    await app.plugins.setEnabled('issue-insights', true);
    app.services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-key' });
    await page.reload();
    await meeting(4);
    await status('Unavailable');
    await panel.getByText(/Use Fetch issues on the Jira tab/).waitFor();
    await tab('Jira').click();
    await button('Fetch issues').click();
    await page.getByText('Import options', { exact: true }).waitFor();
    const cardCalls = files.jira.calls.length;
    await action.click();
    await status('Ready');
    assert.equal(await panel.locator('.insights-fields').isVisible(), false);
    await button('Extract Issue Insights').click();
    await status('Completed');
    await panel.getByText('Waiting for access.', { exact: true }).waitFor();
    app.services.ai.remove('openai');
    await page.reload();
    await status('Completed');
    await panel.locator('.insights-evidence summary').click();
    await panel.getByText(dailyQuote, { exact: true }).waitFor();
    assert.equal(dailyCalls, 1);
    assert.equal(files.jira.calls.length, cardCalls);
    assert.equal(readdirSync(join(root, 'plugins')).includes('jira-analytics'), false);
    files.jira.override = undefined;
    const access = await provision(app, files.project);
    for (const [i, mode] of [[1, 'mixed'], [2, 'empty'], [3, 'unlinked']]) {
      await saveReview(files, app.api, access, i, mode);
    }
    const beforeReview = files.jira.calls.length;
    const savedDb = readFileSync(files.file);
    let detailReads = 0;
    page.on('request', request => { if (request.url().includes('/issue-insights/observations')) detailReads++; });
    async function meeting(index) {
      await page.goto(origin + '/#meeting/' + files.mids[index] + '/plugin-issue-insights-extract');
      await page.getByRole('heading', { name: JSON.parse(readFileSync(join(files.dirs[index], 'session.json'))).meetingName,
        exact: true }).waitFor();
      await action.waitFor();
      if (await action.getAttribute('aria-selected') !== 'true') await action.click();
    }
    const groups = panel.locator('.insights-group');
    const quotes = panel.locator('.insights-evidence');
    await meeting(1);
    await panel.getByText('Dashboard filters', { exact: true }).waitFor();
    assert.equal(await panel.getByText('Search result previews <img src=x onerror=alert(1)>', { exact: true }).count(), 1);
    assert.equal(await groups.count(), 9);
    assert.equal(await groups.locator('> summary').first().textContent(), 'PIM-4200Dashboard filters4 observations');
    assert.equal(await groups.locator('> ul li').count(), 27);
    assert.equal(await button('Extract again').isDisabled(), true);
    assert.equal(await panel.locator('img').count(), 0);
    assert.equal(await panel.locator('.insights-observation-text').filter({ hasText: /Check this literal text <img/ }).count(), 1);
    assert.equal(await panel.getByRole('link', { name: 'Open PIM-4200 in Jira' }).getAttribute('href'),
      'https://fixture.atlassian.net/browse/PIM-4200');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await panel.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top - 88));
    await shot('multiple-issues');
    const blockers = panel.getByText('Тестирование ждёт примеров некорректных файлов.', { exact: true });
    await blockers.waitFor();
    const first = quotes.first();
    assert.equal(await first.locator('blockquote').first().isVisible(), false);
    await first.locator('summary').click();
    assert.equal(await first.locator('blockquote:visible').count(), 2);
    await first.getByText('Source · 04:32', { exact: true }).waitFor();
    await shot('evidence');
    const prevReads = detailReads;
    await page.waitForResponse(r => r.url().includes('/issue-insights/status') && r.ok());
    assert.equal(detailReads, prevReads, 'status polling does not fetch the packet again');
    assert.equal(await first.locator('blockquote:visible').count(), 2);
    await button('Collapse all').click();
    assert.equal(await groups.locator('> ul:visible').count(), 0);
    await button('Expand all').click();
    assert.equal(await groups.locator('> ul:visible').count(), 9);
    const unlinked = groups.last();
    await unlinked.scrollIntoViewIfNeeded();
    await shot('unlinked');
    assert.equal(await unlinked.locator('.insights-timecode').count(), 3);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await panel.locator('.insights-view-heading').scrollIntoViewIfNeeded();
    await shot('narrow-observations');
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.reload(); await panel.getByText('Dashboard filters', { exact: true }).waitFor();
    await tab('Recording').click(); await action.click();
    await panel.getByText('Dashboard filters', { exact: true }).waitFor();
    await meeting(2);
    await panel.getByText('No issue insights were found in this meeting.').waitFor();
    assert.equal(await groups.count(), 0);
    await shot('empty');

    // Hold a response past the next navigation to check that it cannot repaint the new meeting.
    let release, arrived;
    const held = new Promise(resolve => { release = resolve; });
    const waiting = new Promise(resolve => { arrived = resolve; });
    await page.route('**/issue-insights/observations?meetingId=' + files.mids[1], async route => {
      const response = await route.fetch();
      arrived();
      await held;
      await route.fulfill({ response }).catch(() => {});
    }, { times: 1 });
    await meeting(1); await waiting;
    await meeting(3);
    await panel.locator('.insights-observation-text').filter({ hasText: 'Confirm the rollout date with the support team.' }).waitFor();
    release();
    assert.equal(await groups.count(), 1);
    assert.equal(await groups.first().locator('.insights-timecode:visible').count(), 0);
    assert.equal(await panel.getByText('Dashboard filters', { exact: true }).count(), 0);

    const transcript = join(files.dirs[1], 'transcription.json');
    const speech = readFileSync(transcript, 'utf8');
    const changed = JSON.parse(speech);
    changed.transcript.text = 'Different transcript';
    changed.transcript.segments = [];
    writeFileSync(transcript, JSON.stringify(changed));
    await meeting(1);
    await status('Outdated');
    await panel.getByText('Dashboard filters', { exact: true }).waitFor();
    await first.locator('summary').click();
    await first.getByText('Source · 04:32', { exact: true }).waitFor();
    await shot('outdated');
    writeFileSync(transcript, speech);

    const analyticsDir = join(root, 'plugins/jira-analytics');
    const policy = join(analyticsDir, readdirSync(analyticsDir).find(name => name.startsWith('state-')));
    const originalPolicy = readFileSync(policy, 'utf8');
    writeFileSync(policy, JSON.stringify({ ...JSON.parse(originalPolicy), denied: ['4201'], revision: 'view-restricted' }));
    await button('Refresh').click();
    await panel.getByText(/Some saved observations are hidden/).waitFor();
    assert.equal(await panel.getByText('Import validation', { exact: true }).count(), 0);
    assert.equal(await panel.getByText('Dashboard filters', { exact: true }).count(), 1);
    writeFileSync(policy, originalPolicy);
    await app.plugins.setEnabled('issue-insights', false);
    await panel.waitFor({ state: 'detached' });
    assert.equal(await action.count(), 0);
    await app.plugins.setEnabled('issue-insights', true);
    assert.equal(files.jira.calls.length, beforeReview);
    assert.deepEqual(readFileSync(files.file), savedDb);
    assert.equal(requests.length, 0);
    await meeting(0);
    app.services.ai.save({ provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-key' });
    app.services.ai.save({ provider: 'zai', model: 'glm-5.4', apiKey: 'fixture-zai-key', activate: false });
    const profile = app.services.compatibleModels.save(undefined, {
      name: 'Local review model', model: 'review', baseUrl: 'https://local.invalid/v1',
    });
    await page.reload(); await action.waitFor(); await shot('meeting');
    await action.click(); await status('Ready');
    await panel.locator('[data-next]').getByText(/glm-5.3-flash · low/).waitFor();
    await shot('default');
    await panel.getByRole('button', { name: 'Settings', exact: true }).click();
    await panel.getByLabel('Provider').selectOption(profile.id);
    await panel.getByText('Send to https://local.invalid/v1/chat/completions').waitFor();
    assert.equal(await panel.getByRole('textbox', { name: 'Model', exact: true }).isEditable(), false);
    assert.equal(await panel.getByLabel('Reasoning effort').isVisible(), false);
    app.services.compatibleModels.save(profile.id, {
      name: 'Renamed review model', model: 'review', baseUrl: 'https://other.invalid/v1',
    });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await panel.getByText(/Inputs changed/).waitFor();
    assert.equal(await button('Extract Issue Insights').isDisabled(), true);
    assert.equal(requests.length, 0);
    await panel.getByRole('button', { name: 'Settings', exact: true }).click();
    await panel.getByLabel('Provider').selectOption('zai');
    const modelChoice = panel.getByRole('combobox', { name: 'Model', exact: true });
    const customModel = panel.getByRole('textbox', { name: 'Custom model ID', exact: true });
    assert.equal(await modelChoice.inputValue(), 'glm-5.4');
    assert.equal(await modelChoice.locator('option[value="glm-4.7"]').count(), 1);
    await modelChoice.selectOption('glm-4.7');
    await panel.getByText('Send to https://api.z.ai/api/paas/v4/chat/completions').waitFor();
    await modelChoice.selectOption('');
    const customPreview = page.waitForRequest(request => request.url().includes('/issue-insights/preview') &&
      request.postDataJSON()?.model === 'fixture-model-v2');
    await customModel.fill('fixture-model-v2');
    assert.equal((await customPreview).postDataJSON().effort, 'default');
    await panel.getByText('Send to https://api.z.ai/api/paas/v4/chat/completions').waitFor();
    await panel.getByLabel('Provider').selectOption('openai');
    assert.equal(await customModel.count(), 0);
    await modelChoice.selectOption('gpt-5');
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
    await button('Extract Issue Insights').click(); await status('Processing');
    await page.waitForResponse(r => r.url().includes('/issue-insights/status') && r.ok());
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, 'gpt-5');
    assert.equal(requests[0].reasoning_effort, 'low');
    await tab('Recording').click(); await action.click(); await status('Processing'); await shot('processing');
    finish(JSON.stringify({ observations: [{ issue: 'i1', kind: 'blocker', text: 'Needs access', certainty: 'reported', match: 'explicit', segments: [0] }] }));
    await status('Completed'); await panel.getByText(/1 observation saved · 1 linked issue/).waitFor();
    await panel.getByText('Needs access', { exact: true }).waitFor(); await shot('completed');
    await page.reload(); await status('Completed');
    await panel.getByText(/sends a new request/).waitFor();
    await shot('repeat');
    await panel.locator('[data-next]').getByText(/glm-5.3-flash · low/).waitFor();
    await panel.locator('[data-result]').getByText(/Saved result · gpt-5/).waitFor();
    page.once('dialog', d => d.dismiss());
    await button('Extract again').click(); await status('Completed'); assert.equal(requests.length, 1);
    page.once('dialog', d => d.accept());
    await button('Extract again').click();
    await page.waitForResponse(r => r.url().includes('/issue-insights/status') && r.ok());
    assert.equal(requests.length, 2);
    assert.equal(requests[1].model, 'glm-5.3-flash');
    assert.equal(requests[1].reasoning_effort, 'low');
    await panel.getByText('Needs access', { exact: true }).waitFor();
    finish('{'); await status('Failed'); await panel.getByText(/1 observation saved/).waitFor();
    await panel.getByText('Needs access', { exact: true }).waitFor();
    assert.equal(files.jira.calls.length, jiraCalls);
    assert.equal(app.services.ai.metadata().providers.openai.model, 'gpt-4.1');
    assert.equal(app.services.ai.metadata().providers.zai.model, 'glm-5.4');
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
