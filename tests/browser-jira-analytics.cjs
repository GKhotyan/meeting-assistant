const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { mkdtempSync, mkdirSync, rmSync, readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Controller } = require('../dist/src/core/meetings/controller');
const { Scheduler } = require('../dist/src/core/scheduling/schedules');
// Analytics captures its clock when the coordinator module loads.
const wallNow = Date.now;
let analyticsNow;
const { composeServices } = (() => {
  Date.now = () => analyticsNow ?? wallNow();
  try { return require('../dist/src/server/composition'); }
  finally { Date.now = wallNow; }
})();
const { createApp } = require('../dist/src/server/app');
const { ScopedStore } = require('../dist/src/infrastructure/storage/scoped-store');
const { jiraConnection } = require('../dist/src/infrastructure/settings/jira');
const { fixture, issue, sampleIssues, day } = require('tsx/cjs/api').require('./plugins/jira-analytics-fixtures.ts', __filename);

// A fixed set of synthetic histories, independently of today's rolling presets.
function chartFixture() {
  let seed = 625;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  const priorities = [
    { id: '1', name: 'Standard', statusColor: '#dc720e' },
    { id: '2', name: 'High', statusColor: '#d13736' },
    { id: '3', name: 'Urgent', statusColor: '#c43375' },
  ];
  const rows = [];
  function add(days, end, priority = 0) {
    const row = issue(rows.length + 1, days, end);
    row.fields.priority = priorities[priority] ?? null;
    rows.push(row);
  }
  const start = Date.UTC(2025, 0, 1);
  // May and June contain 100 completions, with release clusters and quiet days.
  for (let i = 0; i < 100; i++) {
    const days = [50, 39, 38, 34, 30, 27, 24, 21, 20, 19, 17, 16][i] ?? 1 + Math.round(14 * random() ** 2);
    const date = i === 0 ? 20 : i < 4 ? 35 : Math.floor(random() * 61);
    const hour = i < 4 ? 12 : 9 + Math.floor(random() * 10);
    add(i === 3 ? 38 : days, start + (120 + date) * day + hour * 3600000, i % 17 === 6 ? 1 : i % 29 === 9 ? 2 : 0);
  }
  for (let i = 0; i < 700; i++) {
    add(Math.round(100 + 3500 * random() ** 3) / 100, start + Math.floor(random() * 120 * day), i % 12 ? 0 : 1);
  }
  const december = Date.UTC(2024, 11, 1);
  for (const [i, days] of [.25, 1, 2, 9].entries()) add(days, december + (i + 1) * day / 5, i);
  for (let i = 0; i < 35; i++) add(i === 0 ? .001 : random() * .8, december + day + Math.floor(random() * 7 * day));
  add(275, december + 8.5 * day);
  return { rows, priorities };
}

function issueInteractionFixture() {
  const groupDay = Date.UTC(2024, 11, 25);
  const cornerDay = groupDay + day;
  const group = Array.from({ length: 10 }, (_, i) => issue(910 + i, 1, groupDay + day / 2));
  const extraStatuses = Array.from({ length: 24 }, (_, i) => ({
    id: String(200 + i),
    name: 'Проверка интеграции · Extended review for service ' + (i + 1),
    statusCategory: { id: '4', key: 'indeterminate', name: 'Working' },
  }));
  const statusIds = extraStatuses.map(status => status.id);
  const early = cornerDay + 1000;
  const late = cornerDay + day - 1000;
  const visits = Array.from({ length: 501 }, (_, i) => ['101', '102'][i % 2]);
  visits[2] = '8'; // A previous completion, followed by a reopen.
  const many = issue(920, 0, early, 1, [...visits, ...statusIds, '8'],
    [...visits.map((_, i) => i === 2 ? 2 * 3600000 : 100), ...statusIds.map((_, i) => i ? 3600000 : 1)]);
  many.fields.summary = 'Синтетическая задача для проверки длинного текста. ' +
    'ReleaseVerificationWithoutSpaces'.repeat(12) + ' · Full summary ends here.';
  many.fields.priority = null;
    const markup = issue(922, 0, late);
    markup.fields.summary = 'Literal <strong data-fixture-markup>Jira summary</strong>';
    const corners = [many, issue(921, 50, early), markup, issue(923, 50, late)];
  return { rows: [...group, ...corners], extraStatuses };
}

// Observe the real 2D calls in the test page, without exporting production internals.
function traceChart() {
  const proto = CanvasRenderingContext2D.prototype;
  for (const name of ['clearRect', 'arc', 'lineTo', 'fillText', 'fill']) {
    const original = proto[name];
    proto[name] = function (...args) {
      if (this.canvas.closest('.jira-analytics')) {
        if (name === 'clearRect') this.canvas.trace = { arcs: [], lines: [], text: [], fills: [] };
        const trace = this.canvas.trace;
        if (name === 'arc') trace.arcs.push(args.slice(0, 3));
        if (name === 'fill') trace.fills.push(this.fillStyle);
        if (name === 'lineTo' && this.getLineDash().length) trace.lines.push(args[1]);
        if (name === 'fillText') trace.text.push(args[0]);
      }
      return original.apply(this, args);
    };
  }
}

(async () => {
  const root = mkdtempSync(join(tmpdir(), 'ma-browser-analytics-'));
  let controller = new Controller(root, () => assert.fail('Unexpected recording'));
  const project = controller.projects.create('Platform delivery');
  const other = controller.projects.create('Mobile releases');
  const now = Date.now();
  const jira = fixture(Array.from({ length: 501 }, (_, i) => issue(i + 1, (i + 1) / 24, now - (1 + i % 120) * day)));
  jira.groups[0].statuses[6].name = 'Reopened for engineering review and release verification';
  let services, server;
  function createServer(instance) {
    services = composeServices(instance, { jiraFetch: jira.jiraFetch });
    const scheduler = new Scheduler(root, instance, () => now);
    server = createApp(instance, { scheduler, publicDir: join(__dirname, '../public'), services });
  }
  createServer(controller);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const projectUrl = origin + '/#project/' + project.id;
  const suffix = '/plugin/jira-analytics/analytics';
  const url = projectUrl + suffix;
  let browser, page;
  const calls = () => jira.calls.length;
  const errors = [];
  let expectConflict = false;
  let expectAccessError = false;
  let issues = 0, points = 0, polls = 0, bundles = 0, posts = 0, puts = 0;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
    page = await browser.newPage({ viewport: { width: 1440, height: 900 }, timezoneId: 'UTC' });
    await page.clock.setFixedTime(new Date(now));
    await page.addInitScript(traceChart);
    page.setDefaultTimeout(10000);
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', e => {
      // A deliberately lost POST and disabling during admission can surface network errors.
      const expected = e.location().url.endsWith('/sync') && (
        posts === 4 && e.text().includes('net::ERR_FAILED') || posts === 5 && e.text().includes('409 (Conflict)'));
      const revisionConflict = expectConflict && e.location().url.endsWith('/preferences') && e.text().includes('409 (Conflict)');
      const accessError = expectAccessError && /\/state(?:\?|$)/.test(e.location().url) &&
        /403 \(Forbidden\)|409 \(Conflict\)/.test(e.text());
      if (/content security policy/i.test(e.text()) || e.type() === 'error' && !expected && !revisionConflict && !accessError)
        errors.push(e.location().url + ' ' + e.text() + ' at submission ' + posts);
    });
    await page.route('**/*', route => {
      const target = new URL(route.request().url());
      if (target.origin !== origin) { errors.push('Unexpected request'); return route.abort(); }
      if (target.pathname === '/plugins/jira-analytics.js') bundles++;
      if (target.pathname.endsWith('/issue')) issues++;
      if (target.pathname.endsWith('/points')) points++;
      if (target.pathname.endsWith('/preferences') && route.request().method() === 'PUT') puts++;
      if (target.pathname.endsWith('/progress')) polls++;
      if (target.pathname.endsWith('/sync')) posts++;
      return route.continue();
    });
    const panel = page.locator('.jira-analytics');
    const button = name => page.getByRole('button', { name, exact: true });
    const tab = name => page.locator('#project-tabs').getByRole('tab', { name, exact: true });
    const text = value => panel.getByText(value, { exact: true }).waitFor();
    const metrics = panel.locator('.analytics-kpis dd');
    const actualRange = panel.locator('.scatter-heading > .muted').first();
    const review = panel.getByRole('dialog', { name: 'Review Jira refresh' });
    const refresh = async () => {
      await button('Refresh').click();
      await review.getByRole('button', { name: 'Refresh Jira data' }).click();
    };
    const expectSample = async count => {
      await metrics.first().getByText(String(count), { exact: true }).waitFor();
      assert.equal(await metrics.count(), 4);
      if (count) await panel.getByRole('img', { name: new RegExp('Cycle Time Scatterplot.* ' + count + ' completed') }).waitFor();
      else assert.equal(await panel.locator('canvas').count(), 0);
    };
    const screen = async name => {
      await page.mouse.move(0, 0);
      for (const [width, height] of [[1280, 800], [1440, 900]]) {
        await page.setViewportSize({ width, height });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
          [...document.querySelectorAll('.jira-analytics, .jira-analytics *')].every(e =>
            !e.clientWidth || e.scrollWidth <= e.clientWidth + 1)), name + ' overflow');
        if (process.env.ANALYTICS_SCREENSHOTS) {
          mkdirSync(process.env.ANALYTICS_SCREENSHOTS, { recursive: true });
          await page.screenshot({ path: join(process.env.ANALYTICS_SCREENSHOTS, name + '-' + width + '.png') });
        }
      }
    };
    await page.goto(projectUrl);
    await tab('Meetings').waitFor();
    assert.equal(await tab('Analytics').count(), 0);
    await page.goto(origin + '/#settings/plugins');
    await button('Enable Jira Analytics').waitFor();
    assert.equal(bundles, 0);
    await button('Enable Jira Analytics').evaluate(el => el.scrollIntoView({ block: 'center' }));
    await screen('01-plugins');
    await button('Enable Jira Analytics').click();
    await button('Disable Jira Analytics').waitFor();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.goto(projectUrl);
    await tab('Analytics').waitFor();
    assert.equal(bundles, 0);
    await tab('Overview').click();
    await tab('Overview').press('ArrowRight');
    await text('Jira connection is not configured.');
    assert.ok(await tab('Analytics').evaluate(el => el === document.activeElement));
    await panel.getByRole('link').click();
    await page.waitForURL('**/#settings/jira');
    await button('Enable Jira Cloud').waitFor();
    assert.equal(calls(), 0);
    jiraConnection(root).save(jira.connection);
    await services.plugins.setEnabled('jira', true);
    assert.equal((await fetch(origin + '/api/projects/' + project.id + '/jira', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'EX' }),
    })).status, 200);
    await services.plugins.setEnabled('jira', false);
    await page.goto(url);
    await text('EX · Example · ID 27');
    await text('https://fixture.atlassian.net');
    assert.equal(calls(), 1);
    await screen('02-linked');
    await button('Load project settings').click();
    await button('Use this project').click();
    await text('Initial synchronization required.');
    const period = panel.getByLabel('Date range');
    const cycle = panel.getByRole('group', { name: /Cycle time statuses/ });
    const completion = panel.getByRole('group', { name: /Completion statuses/ });
    assert.equal(await cycle.getByRole('checkbox').count(), 9);
    assert.equal(await cycle.getByRole('checkbox', { checked: true }).count(), 6);
    assert.equal(await completion.getByRole('checkbox', { checked: true }).count(), 1);
    const work = cycle.getByRole('checkbox', { name: 'BACKEND DONE' });
    const done = completion.getByRole('checkbox', { name: 'Done', exact: true });
    await done.uncheck();
    await text('Select at least one completion status.');
    assert.ok(await button('Load Jira data').isDisabled());
    await done.check();
    await work.uncheck();
    await period.selectOption('last-3-months');
    await period.selectOption('last-6-months');
    await panel.locator('button:enabled', { hasText: 'Load Jira data' }).waitFor();
    await screen('03-statuses');
    assert.equal(calls(), 6);
    const unavailable = () => new Response('private-error', { status: 503, headers: { 'Retry-After': '3600' } });
    jira.override = unavailable;
    await button('Load Jira data').click();
    await text('Jira is temporarily unavailable.');
    assert.equal(calls(), 7);
    const hold = Promise.withResolvers();
    jira.override = async ({ path, body }) => {
      if (path === 'changelog/bulkfetch' && body.issueIdsOrKeys.includes('201')) await hold.promise;
    };
    await button('Load Jira data').click();
    await panel.getByText(/Loading status history/).waitFor();
    await screen('04-progress');
    await tab('Meetings').click();
    await panel.waitFor({ state: 'detached' });
    const paused = polls;
    await page.waitForTimeout(1450);
    assert.equal(polls, paused);
    await page.goBack();
    await panel.getByText(/Loading status history/).waitFor();
    await page.goForward();
    await panel.waitFor({ state: 'detached' });
    await tab('Analytics').click();
    await panel.getByText(/Loading status history/).waitFor();
    hold.resolve();
    await expectSample(501);
    assert.equal(points, 2);
    assert.deepEqual(await metrics.allTextContents(), ['501','10.5 days','17.8 days','19.8 days']);
    const preciseMedian = panel.locator('#analytics-kpi-p50');
    await metrics.nth(1).hover();
    await preciseMedian.waitFor();
    assert.equal(await preciseMedian.textContent(), '10d 11h');
    await page.mouse.move(0, 0);
    await preciseMedian.waitFor({ state: 'hidden' });
    await metrics.nth(1).focus();
    await preciseMedian.waitFor();
    assert.equal(await metrics.nth(1).getAttribute('aria-describedby'), 'analytics-kpi-p50');
    await page.keyboard.press('Escape');
    await preciseMedian.waitFor({ state: 'hidden' });
    assert.equal(calls(), 30);
    await screen('05-kpi');
    const initialChart = await panel.locator('canvas').getAttribute('aria-label');
    await button('Refresh').click();
    await review.getByText('https://fixture.atlassian.net', { exact: true }).waitFor();
    await review.getByText('EX · Example · ID 27', { exact: true }).waitFor();
    await review.getByText(/Completion statuses: Done/).waitFor();
    assert.equal(calls(), 30);
    assert.ok(await review.getByRole('button', { name: 'Cancel' }).evaluate(el => el === document.activeElement));
    await page.keyboard.press('Escape');
    await review.waitFor({ state: 'detached' });
    assert.ok(await button('Refresh').evaluate(el => el === document.activeElement));
    jira.override = unavailable;
    const fullRange = page.waitForRequest(request => request.url().endsWith('/sync'));
    await refresh();
    const refreshInput = (await fullRange).postDataJSON();
    assert.equal(refreshInput.end, new Date((Math.floor(now / day) + 1) * day).toISOString());
    assert.ok(refreshInput.formVersion);
    await text('Jira is temporarily unavailable.');
    await expectSample(501);
    await screen('06-refresh-error');
    assert.equal(await panel.locator('canvas').getAttribute('aria-label'), initialChart);
    assert.equal(calls(), 31);
    jira.override = undefined;
    // Lose the accepted POST response. The UI must recover via local state, never replay the POST.
    await page.route('**/jira-analytics/sync', async route => {
      posts++;
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort();
    }, { times: 1 });
    await refresh();
    await expectSample(501);
    assert.equal(posts, 4);
    assert.equal(calls(), 54);
    await page.reload();
    await expectSample(501);
    const filters = panel.getByRole('complementary', { name: 'Scatterplot filters' });
    const section = name => filters.locator('details').filter({ has: page.locator('summary').getByText(name, { exact: true }) });
    const toggleGroup = name => section(name).locator('summary').click();
    const filterBox = (group, name) => section(group).getByRole('checkbox', { name, exact: true });
    const saved = () => panel.locator('button:enabled', { hasText: 'Refresh' }).waitFor();
    await toggleGroup('Cycle time statuses');
    assert.equal(await work.isChecked(), false);
    await toggleGroup('Cycle time statuses');
    await saved();
    assert.equal(await period.inputValue(), 'last-6-months');
    const previousPeriod = await actualRange.textContent();
    // At month end the six-month start can stay clamped for several days.
    const daysToAdvance = new Date(now).getUTCDate() >= 27 ? 4 : 1;
    analyticsNow = now + daysToAdvance * day;
    await page.clock.setFixedTime(new Date(analyticsNow));
    // Visibility alone must not advance the displayed preset after the date changes.
    await filterBox('Percentiles', '30%').check();
    await panel.locator('button:enabled', { hasText: 'Refresh' }).waitFor();
    assert.equal(await actualRange.textContent(), previousPeriod);
    await page.reload();
    await text('Refresh to include the latest changes.');
    await expectSample(501);
    assert.notEqual(await actualRange.textContent(), previousPeriod);
    assert.equal(await panel.getByText(/Additional data required/).count(), 0);
    assert.equal(calls(), 54);
    const clipped = page.waitForResponse(response => response.url().includes('/points?') &&
      new URL(response.url()).searchParams.get('start') === new Date(Math.floor(analyticsNow / day) * day - 29 * day).toISOString());
    await period.selectOption('last-30-days');
    const clippedResponse = await clipped;
    const clippedRows = await clippedResponse.json();
    const serverStateUrl = origin + '/api/projects/' + project.id + '/plugins/jira-analytics/state';
    const checkedAt = (await (await fetch(serverStateUrl)).json()).coverage.checkedAtMs;
    assert.equal(new URL(clippedResponse.url()).searchParams.get('end'), new Date(checkedAt).toISOString());
    assert.ok(clippedRows.items.length > 0 && clippedRows.items.length < 501);
    await expectSample(clippedRows.items.length);
    assert.match(await actualRange.textContent(), /\d\d:\d\d$/);
    assert.equal(calls(), 54);
    await period.selectOption('custom');
    await panel.getByLabel('From', { exact: true }).fill(new Date(now - 7 * day).toISOString().slice(0, 10));
    await panel.getByLabel('Through', { exact: true }).fill(new Date(now).toISOString().slice(0, 10));
    await text('Coverage ends within the selected custom range. Refresh to check for changes.');
    assert.equal(calls(), 54);
    await screen('coverage-partial');
    const nextDay = new Date(now + day).toISOString().slice(0, 10);
    await panel.getByLabel('Through', { exact: true }).fill(nextDay);
    await panel.getByLabel('From', { exact: true }).fill(nextDay);
    await panel.getByText(/^Additional data required/).waitFor();
    assert.equal(await metrics.count(), 0);
    assert.equal(await actualRange.textContent(), '');
    assert.equal(await panel.locator('canvas').count(), 0);
    await screen('coverage-unchecked-day');
    assert.equal(calls(), 54);
    analyticsNow = undefined;
    await page.clock.setFixedTime(new Date(now));
    await period.selectOption('last-30-days');
    await expectSample(29 * 4 + 21);
    await period.selectOption('last-12-months');
    await text('Showing the verified part of the selected range. Refresh to load the full range.');
    await expectSample(501);
    await period.selectOption('custom');
    const ymd = days => new Date(now - days * day).toISOString().slice(0, 10);
    await panel.getByLabel('From', { exact: true }).fill(ymd(150));
    await panel.getByLabel('Through').fill(ymd(145));
    await expectSample(0);
    assert.deepEqual(await metrics.allTextContents(), ['0','—','—','—']);
    await text('No completed issues.');
    await screen('coverage-verified-empty');
    await panel.getByLabel('Through').fill(ymd(120));
    await expectSample(4);
    await text('Small sample · Fewer than 20 issues');
    await page.goto(origin + '/#project/' + other.id + suffix);
    await text('Jira project is not selected.');
    await panel.getByLabel('Jira project key').fill('EX');
    await text('Jira project · EX');
    await page.goto(url);
    await expectSample(4);
    const idle = polls;
    await page.waitForTimeout(1450);
    assert.equal(polls, idle);
    assert.equal(calls(), 54);
    const blocked = Promise.withResolvers();
    jira.override = async ({ signal }) => {
      blocked.resolve(signal);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return unavailable();
    };
    await refresh();
    const signal = await blocked.promise;
    await services.plugins.setEnabled('jira-analytics', false);
    assert.ok(signal.aborted);
    await page.evaluate(() => PluginUI.refresh());
    await page.waitForURL(projectUrl);
    await panel.waitFor({ state: 'detached' });
    assert.equal(await tab('Analytics').count(), 0);
    await services.plugins.setEnabled('jira-analytics', true);
    await page.evaluate(() => PluginUI.refresh());
    await tab('Analytics').click();
    await expectSample(4);
    await text('Synchronization interrupted.');
    await page.goto(origin + '/#settings/plugins');
    await button('Disable Jira Analytics').click();
    await button('Enable Jira Analytics').waitFor();
    await page.goto(projectUrl);
    await tab('Meetings').waitFor();
    assert.equal(await tab('Analytics').count(), 0);
    assert.equal(calls(), 55);
    assert.equal(posts, 5);
    assert.deepEqual(errors, []);
    await services.plugins.setEnabled('jira-analytics', true);
    const visual = chartFixture();
    const nave = sampleIssues()[4];
    const naveDate = Date.UTC(2025, 6, 1, 12);
    const historyShift = naveDate - Date.parse(nave.fields.updated);
    const shifted = value => new Date(Date.parse(value) + historyShift).toISOString();
    nave.fields.created = shifted(nave.fields.created);
    nave.fields.updated = shifted(nave.fields.updated);
    for (const change of nave.history) change.created = shifted(change.created);
    nave.id = '900';
    nave.key = 'EX-900';
    nave.fields.summary = 'Automating release names with conditions and templates';
    const interaction = issueInteractionFixture();
    const closed = issue(901, 1, Date.UTC(2024, 11, 22, 12), 1, ['101', '9']);
    const epic = issue(902, 1, Date.UTC(2024, 11, 22, 13), 2);
    const subtask = issue(903, 1, Date.UTC(2024, 11, 22, 14), 3);
    visual.rows[0].fields.resolution = { id: '2', name: 'Cancelled' };
    visual.rows[0].fields.issuetype = { ...jira.types[3] };
    const incomplete = issue(904, 1, Date.UTC(2025, 5, 15, 12));
    incomplete.history[0].items[0].to = '4';
    jira.rows = [...visual.rows, nave, closed, epic, subtask, incomplete, ...interaction.rows];
    jira.groups[0].statuses[6].name = 'Повторно открыто для проверки интеграции и готовности к выпуску';
    jira.groups[0].statuses.push({ ...jira.groups[0].statuses[0], id: '108' }, ...interaction.extraStatuses,
      { id: '99', name: 'Released', statusCategory: { id: '3', key: 'done', name: 'Done' } });
    jira.override = ({ path }) => path === 'priority/search'
      ? Response.json({ values: visual.priorities, startAt: 0, maxResults: 50, total: 3 }) : undefined;
    await page.reload();
    await page.goto(origin + '/#project/' + other.id + suffix);
    await panel.getByLabel('Jira project key').fill('EX');
    await button('Load project settings').click();
    await button('Use this project').click();
    await text('Initial synchronization required.');
    await period.selectOption('custom');
    async function custom(from, through) {
      await panel.getByLabel('From', { exact: true }).fill(from);
      await panel.getByLabel('Through').fill(through);
    }
    await custom('2024-12-01', '2025-07-01');
    await completion.getByRole('checkbox', { name: 'Closed', exact: true }).check();
    await button('Load Jira data').click();
    await expectSample(842 + interaction.rows.length);
    const chart = panel.locator('canvas');
    const trace = () => chart.evaluate(el => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(el.trace)))));
    const screenshot = async (name, width = 1440, height = 900, hover = false) => {
      await saved();
      if (!hover) await page.mouse.move(0, 0);
      await page.setViewportSize({ width, height });
      await page.evaluate(() => {
        if (document.activeElement.matches('input, summary')) document.activeElement.blur();
        window.scrollTo(0, 0);
      });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
        [...document.querySelectorAll('.jira-analytics *')].every(e => !e.clientWidth || e.scrollWidth <= e.clientWidth + 1)), name);
      if (width >= 1280 && await chart.count()) {
        await page.waitForFunction(() => {
          const canvas = document.querySelector('.jira-analytics canvas');
          return canvas && canvas.getBoundingClientRect().bottom <= innerHeight;
        }, undefined, { timeout: 3000 });
      }
      if (process.env.ANALYTICS_SCREENSHOTS)
        await page.screenshot({ path: join(process.env.ANALYTICS_SCREENSHOTS, name + '.png'), fullPage: width < 600 });
    };
    const subset = async (from, through, count) => {
      await custom(from, through);
      await expectSample(count);
      if (count) assert.equal((await trace()).arcs.length, count);
    };
    await subset('2025-01-01', '2025-06-30', 800);
    await screenshot('large');
    const large = await trace();
    await subset('2025-05-01', '2025-06-30', 100);
    await panel.getByText(/1 issue excluded due to incomplete history in the snapshot/).waitFor();
    assert.equal(await panel.getByText(/filtered out/).count(), 0);
    await screenshot('main');
    const main = await trace();
    assert.ok(main.arcs[0][2] > large.arcs[0][2]);
    assert.deepEqual(new Set(main.fills), new Set(visual.priorities.map(p => p.statusColor)));
    assert.equal(main.lines.length, 5);
    assert.deepEqual(main.lines, [98, 95, 85, 70, 50].map(rank => main.arcs[rank - 1][1]));
    assert.deepEqual(main.arcs[96], main.arcs[97]);
    assert.match(await chart.getAttribute('aria-label'), /1 May 2025.*30 Jun 2025.*1 d to 50 d.*P95 · 27 d/);
    const requestCounts = () => [calls(), points, posts];
    const local = requestCounts();
    const kpis = await metrics.allTextContents();
    const [x, y] = main.arcs.at(-1);
    await chart.hover({ position: { x, y } });
    assert.ok((await trace()).arcs.at(-1)[2] > main.arcs.at(-1)[2]);
    await panel.locator('.issue-popup:popover-open .issue-key').waitFor();
    await screenshot('hover', 1440, 900, true);
    await page.mouse.move(0, 0);
    await page.locator('.issue-popup').waitFor({ state: 'hidden' });
    const afterHoverIssues = issues;
    assert.deepEqual((await trace()).arcs, main.arcs);
    await chart.focus();
    assert.ok(await chart.evaluate(el => el === document.activeElement));
    await chart.evaluate(el => el.blur());
    await page.setViewportSize({ width: 1440, height: 800 });
    await page.waitForFunction(previous => document.querySelector('.jira-analytics canvas').trace.arcs.at(-1)[1] !== previous, y);
    const [resizedX, resizedY] = (await trace()).arcs.at(-1);
    assert.equal(resizedX, x);
    await chart.hover({ position: { x: resizedX, y: resizedY } });
    await panel.locator('.issue-popup:popover-open .issue-key').waitFor();
    assert.ok((await trace()).arcs.at(-1)[2] > main.arcs.at(-1)[2]);
    await page.mouse.move(0, 0);
    await panel.locator('.issue-popup').waitFor({ state: 'hidden' });
    await screenshot('desktop-1280', 1280, 800);
    assert.notEqual((await trace()).arcs.at(-1)[0], x);
    await screenshot('mobile', 390, 844);
    await screenshot('narrow', 850, 1200);
    await page.setViewportSize({ width: 1430, height: 900 });
    const session = await page.context().newCDPSession(page);
    await session.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.jira-analytics canvas');
      return canvas.width === canvas.clientWidth * 2;
    }).catch(async error => {
      console.error(await chart.evaluate(el => ({ dpr: devicePixelRatio, width: el.width, css: el.clientWidth })));
      throw error;
    });
    if (process.env.ANALYTICS_SCREENSHOTS) {
      const { data } = await session.send('Page.captureScreenshot');
      const png = Buffer.from(data, 'base64');
      assert.equal(png.readUInt32BE(16), 2880);
      writeFileSync(join(process.env.ANALYTICS_SCREENSHOTS, 'retina.png'), png);
    }
    await session.send('Emulation.clearDeviceMetricsOverride');
    await session.detach();
    await page.waitForFunction(() => devicePixelRatio === 1);
    await page.setViewportSize({ width: 1440, height: 900 });
    const box = name => filterBox('Percentiles', name);
    const all = box('All');
    assert.ok(await all.evaluate(el => el.indeterminate));
    assert.equal(await box('30%').isChecked(), false);
    await screenshot('percentiles');
    await all.click();
    assert.ok(await all.isChecked());
    assert.equal((await trace()).lines.length, 6);
    await all.click();
    assert.equal((await trace()).lines.length, 0);
    assert.doesNotMatch(await chart.getAttribute('aria-label'), /P50/);
    await box('50%').check();
    await box('85%').check();
    await panel.locator('button:enabled', { hasText: 'Refresh' }).waitFor();
    await screenshot('p50-p85');
    assert.deepEqual((await trace()).lines, [main.arcs[84][1], main.arcs[49][1]]);
    assert.deepEqual((await trace()).arcs, main.arcs);
    assert.deepEqual(await metrics.allTextContents(), kpis);
    assert.deepEqual(requestCounts(), local);
    assert.equal(issues, afterHoverIssues);
    await page.reload();
    await expectSample(100);
    assert.deepEqual((await trace()).lines, [main.arcs[84][1], main.arcs[49][1]]);
    await all.click();
    await subset('2024-12-01', '2024-12-01', 4);
    await screenshot('ties');
    assert.equal((await trace()).lines.length, 3);
    assert.ok((await trace()).text.includes('P85 / P95 / P98 · 9 d'));
    await subset('2024-12-02', '2024-12-08', 35);
    await screenshot('subday');
    assert.match(await chart.getAttribute('aria-label'), /<0.01 d/);
    await subset('2024-12-02', '2024-12-09', 36);
    await screenshot('outlier');
    await subset('2024-12-09', '2024-12-09', 1);
    assert.equal((await trace()).lines.length, 1);
    await subset('2024-12-10', '2024-12-20', 0);
    await screenshot('empty');
    await subset('2025-05-01', '2025-06-30', 100);
    await box('30%').uncheck();
    await saved();
    const filterCalls = calls();
    const loadedPages = points;
    const toggleFilters = button('Filters');
    const chartWidth = () => chart.evaluate(el => el.clientWidth);
    const openWidth = await chartWidth();
    await screenshot('filters-open');
    await screenshot('filters-open-1280', 1280, 800);
    await page.setViewportSize({ width: 1440, height: 900 });
    await toggleFilters.click();
    await filters.waitFor({ state: 'hidden' });
    assert.ok(await chartWidth() > openWidth);
    await screenshot('filters-closed');
    await saved();
    assert.equal(points, loadedPages);
    await page.reload();
    await expectSample(100);
    await filters.waitFor({ state: 'hidden' });
    await toggleFilters.click();
    await filters.waitFor();
    assert.equal(await chartWidth(), openWidth);
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.jira-analytics canvas');
      return canvas.width === canvas.clientWidth;
    });

    const setGroup = async (group, open) => {
      if (await section(group).evaluate(el => el.open) !== open) await toggleGroup(group);
    };
    assert.deepEqual(await filters.locator('details').evaluateAll(groups => groups.map(group => group.open)),
      [true, true, true, false, false, false]);
    await setGroup('Percentiles', false);
    await screenshot('priority-and-types');
    const priority = name => filterBox('Priorities', name);
    const type = name => filterBox('Issue types', name);
    assert.equal(await type('Feature').isChecked(), false); // Epic by hierarchy, with a custom name.
    assert.equal(await type('Child').count(), 0);
    const dots = await section('Priorities').locator('.priority-swatch').evaluateAll(dots => dots.map(dot =>
      '#' + getComputedStyle(dot).backgroundColor.match(/\d+/g).map(n => (+n).toString(16).padStart(2, '0')).join('')));
    assert.deepEqual(new Set(dots), new Set(['#627086', ...main.fills]));
    const beforeLocal = points;
    await priority('High').uncheck();
    const reduced = main.fills.filter(color => color !== visual.priorities[1].statusColor).length;
    await expectSample(reduced);
    assert.ok(await priority('All').evaluate(el => el.indeterminate));
    assert.equal(await section('Priorities').locator('.filter-count').textContent(), '3 of 4');
    await type('Custom').uncheck();
    await expectSample(reduced - 1);
    await text(101 - reduced + ' issues filtered out');
    await type('Task').uncheck();
    await expectSample(0);
    await text('100 issues filtered out'); // Rejected by multiple criteria, counted once.
    await type('Task').check();
    await expectSample(reduced - 1);
    assert.equal(await section('Issue types').locator('.filter-count').textContent(), '1 of 3');
    await screenshot('partial-priorities-and-types');
    await priority('All').click();
    await expectSample(99);
    await priority('All').click();
    await expectSample(0);
    assert.deepEqual(await metrics.allTextContents(), ['0','—','—','—']);
    assert.ok(await priority('All').evaluate(el => !el.checked && !el.indeterminate));
    await panel.getByText(/No issues match the selected filters\./).waitFor();
    await screenshot('filters-empty');
    await priority('All').click();
    await type('Custom').check();
    await expectSample(100);
    await setGroup('Priorities', false);
    await setGroup('Issue types', false);
    await setGroup('Excluded resolutions', true);
    const resolution = name => filterBox('Excluded resolutions', name);
    await resolution('Cancelled').check();
    await expectSample(99);
    await resolution('No resolution').check();
    await expectSample(0);
    await button('Clear exclusions').click();
    await expectSample(100);
    await setGroup('Completion statuses', true);
    await resolution('No resolution').scrollIntoViewIfNeeded();
    await screenshot('completion-and-resolutions');
    await saved();
    assert.equal(points, beforeLocal);
    await page.reload();
    await expectSample(100);
    assert.deepEqual(await filters.locator('details').evaluateAll(groups => groups.map(group => group.open)),
      [false, false, false, false, true, true]);

    const complete = name => filterBox('Completion statuses', name);
    await complete('Done').uncheck();
    await expectSample(0);
    assert.equal(await panel.getByText(/Additional data required/).count(), 0);
    await complete('Closed').uncheck();
    await text('Select at least one completion status.');
    assert.equal(await metrics.count(), 0);
    await complete('Done').check();
    await expectSample(100);
    await complete('Released').check();
    await panel.getByText(/Additional data required.*Released/).waitFor();
    await expectSample(842 + interaction.rows.length);
    await panel.getByText(/Showing saved data/).waitFor();
    await panel.getByText('Calculation details', { exact: true }).click();
    await panel.locator('.analytics-calculation').getByText(/Done.*Closed|Closed.*Done/).waitFor();
    await panel.getByText('Calculation details', { exact: true }).click();
    await screenshot('additional-data-required');
    await chart.press('ArrowRight');
    await panel.locator('.issue-popup:popover-open .issue-key').waitFor();
    const savedIssue = page.waitForRequest(request => request.url().includes('/issue?') &&
      new URL(request.url()).searchParams.get('view') === 'detail');
    await chart.press('Enter');
    assert.match(new URL((await savedIssue).url()).searchParams.get('criteriaRevision'), /^\d+\.\d+\.1\./);
    await panel.locator('.analytics-issue-drawer[open] h2 a').waitFor();
    await page.keyboard.press('Escape');
    await panel.locator('.analytics-issue-drawer').waitFor({ state: 'detached' });
    await complete('Released').uncheck();
    await expectSample(100);

    await subset('2024-12-01', '2024-12-01', 4);
    await setGroup('Priorities', true);
    await priority('All').click();
    await expectSample(0);
    await priority('No priority').check();
    await expectSample(1);
    assert.deepEqual((await trace()).fills, ['#627086']);
    await priority('All').click();
    await setGroup('Priorities', false);
    await setGroup('Completion statuses', false);
    await setGroup('Excluded resolutions', false);
    await setGroup('Cycle time statuses', true);
    const cycleStatus = name => filterBox('Cycle time statuses', name);
    const backendDev = cycleStatus('BACKEND DEV (101)');
    const frontDev = cycleStatus('FRONT DEV');
    const median = value => metrics.nth(1).getByText(value, { exact: true }).waitFor();
    const popup = panel.locator('.issue-popup:popover-open');
    const drawer = panel.locator('.analytics-issue-drawer[open]');
    const closeDrawer = drawer.getByRole('button', { name: 'Close issue details' });
    const cardKey = key => popup.locator('.issue-key').getByText(key, { exact: true }).waitFor();
    const detailKey = key => drawer.getByRole('link', { name: key, exact: true }).waitFor();
    const cursorAt = async index => {
      await chart.scrollIntoViewIfNeeded();
      const bounds = await chart.boundingBox();
      const [x, y] = (await trace()).arcs.at(index);
      return { x: bounds.x + x, y: bounds.y + y };
    };
    const hoverPoint = async index => {
      const { x, y } = await cursorAt(index);
      await page.mouse.move(x, y);
      return { x, y };
    };
    const clickPoint = async index => {
      const { x, y } = await cursorAt(index);
      await page.mouse.click(x, y);
    };
    const hideCard = async () => {
      await page.mouse.move(0, 0);
      await popup.waitFor({ state: 'hidden' });
    };
    const capture = async name => {
      if (process.env.ANALYTICS_ISSUE_SCREENSHOTS) {
        mkdirSync(process.env.ANALYTICS_ISSUE_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.ANALYTICS_ISSUE_SCREENSHOTS, name + '.png') });
      }
    };
    const assertPlacement = async point => {
      const rect = await popup.boundingBox();
      const viewport = page.viewportSize();
      assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= viewport.width &&
        rect.y + rect.height <= viewport.height, JSON.stringify(rect));
      assert.ok(point.x < rect.x || point.x > rect.x + rect.width || point.y < rect.y || point.y > rect.y + rect.height);
      assert.ok(await popup.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    };
    const cardTimes = () => popup.locator('.issue-card-times li').allTextContents();
    const bars = drawer.locator('.issue-bars li');
    const history = drawer.locator('.issue-history li');
    const naveTimes = [
      ['BACKEND DEV (101)', '21d 2h 24m', 30384],
      ['BACKEND DONE', '1d 12h 5m', 2165],
      ['FRONT DEV', '16d 3h 14m', 23234],
      ['FRONT REVIEW', '6d 19h 47m', 9827],
      ['READY FOR TEST', '27m', 27],
      ['In Test', '1d 1h 38m', 1538],
      ['Повторно открыто для проверки интеграции и готовности к выпуску', '2d 20h 22m', 4102],
    ];
    await subset('2025-07-01', '2025-07-01', 1);
    await cycleStatus('All').click();
    await median('49.5 days');
    await section('Cycle time statuses').getByText(/^Completion time is excluded\./).waitFor();
    await screenshot('cycle-statuses');
    await cycleStatus('All').focus();
    await page.keyboard.press('End');
    await cycleStatus('Повторно открыто для проверки интеграции и готовности к выпуску').scrollIntoViewIfNeeded();
    await screenshot('long-status-names');
    await saved();
    const navePoint = await hoverPoint(0);
    await cardKey('EX-900');
    await assertPlacement(navePoint);
    assert.equal(await popup.locator('.issue-total').textContent(), '49d 11h 57m');
    assert.deepEqual(await cardTimes(), naveTimes.map(([name, time]) => name + time));
    assert.equal(await popup.locator('.issue-longest').textContent(), '21d 2h 24m');
    await capture('01-nave-hover');
    const loaded = issues;
    await page.mouse.move(navePoint.x + 1, navePoint.y);
    const cardRect = await popup.boundingBox();
    await page.mouse.move(cardRect.x + 5, cardRect.y + cardRect.height / 3, { steps: 7 });
    await page.waitForTimeout(280);
    assert.equal(await popup.count(), 1);
    assert.equal(issues, loaded);
    await hideCard();
    await hoverPoint(0);
    await cardKey('EX-900');
    assert.equal(issues, loaded, 'A verified cached card should not reload issue data');
    await clickPoint(0);
    await detailKey('EX-900');
    assert.ok(await closeDrawer.evaluate(el => el === document.activeElement));
    const link = drawer.getByRole('link', { name: 'EX-900' });
    assert.equal(await link.getAttribute('href'), 'https://fixture.atlassian.net/browse/EX-900');
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    assert.deepEqual(await drawer.locator('dd').allTextContents().then(values => values.slice(3)), ['49d 11h 57m', '0']);
    await capture('08-issue-drawer');
    const ranked = [...naveTimes].sort((a, b) => b[2] - a[2]);
    assert.deepEqual(await bars.allTextContents(), ranked.map(([name, time, minutes]) => {
      const percent = minutes * 60000 / 4_276_620_000 * 100;
      return name + time + ' · ' + (percent < .1 ? '<0.1%' : percent.toFixed(1) + '%');
    }));
    assert.deepEqual(await bars.locator('progress').evaluateAll(elements => elements.map(el => el.value)),
      ranked.map(([, , minutes]) => minutes * 60000 / 4_276_620_000));
    await drawer.getByRole('heading', { name: 'Time by status' }).evaluate(el => el.scrollIntoView({ block: 'start' }));
    await capture('09-time-by-status');
    await drawer.getByRole('heading', { name: 'Status history' }).evaluate(el => el.scrollIntoView({ block: 'start' }));
    assert.equal(await history.count(), 8);
    assert.equal(await history.locator('.issue-history-marker').count(), 7);
    assert.equal(await history.locator('.issue-history-status').count(), 1);
    assert.match(await history.last().textContent(), /Excluded · After completion · Current at snapshot/);
    await capture('10-status-history');
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'hidden' });
    assert.ok(await chart.evaluate(el => el === document.activeElement));
    await hoverPoint(0);
    await cardKey('EX-900');
    await backendDev.uncheck();
    await median('28.4 days');
    assert.equal(await popup.count(), 0);
    await hoverPoint(0);
    await cardKey('EX-900');
    assert.equal(await popup.locator('.issue-total').textContent(), '28d 9h 33m');
    assert.deepEqual(await cardTimes(), naveTimes.slice(1).map(([name, time]) => name + time));
    await capture('12-excluded-backend-dev');
    await clickPoint(0);
    await detailKey('EX-900');
    assert.equal(await bars.getByText('BACKEND DEV (101)', { exact: true }).count(), 0);
    assert.match(await history.first().textContent(), /BACKEND DEV \(101\).*Excluded · Not selected/);
    await closeDrawer.click();
    await drawer.waitFor({ state: 'hidden' });

    const beforeRapid = { points, puts };
    await cycleStatus('All').click(); // Partial -> all.
    await cycleStatus('All').click(); // All -> none.
    await text('Select at least one cycle time status.');
    assert.equal(await metrics.count(), 0);
    await backendDev.check();
    await frontDev.check();
    await median('37.2 days');
    assert.equal(points, beforeRapid.points + 1);
    assert.equal(puts, beforeRapid.puts + 1);

    const intercepted = Promise.withResolvers();
    const releaseResponse = Promise.withResolvers();
    await page.route('**/jira-analytics/points?*', async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      intercepted.resolve(route.request().url());
      await releaseResponse.promise;
      await route.fulfill({ response }).catch(() => {});
    }, { times: 1 });
    await backendDev.uncheck();
    const staleUrl = await intercepted.promise;
    const cancelled = page.waitForEvent('requestfailed', req => req.url() === staleUrl);
    await backendDev.check();
    assert.match((await cancelled).failure().errorText, /ABORTED/);
    await median('37.2 days');
    releaseResponse.resolve();
    await saved();
    await page.reload();
    await median('37.2 days');
    assert.ok(await backendDev.isChecked());
    assert.ok(await frontDev.isChecked());

    const preferencesUrl = origin + '/api/projects/' + other.id + '/plugins/jira-analytics/';
    const current = await (await fetch(preferencesUrl + 'state')).json();
    const competingSave = await fetch(preferencesUrl + 'preferences', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: current.prefsRevision, catalogRevision: current.catalogRevision,
        patch: { visiblePercentiles: [95] } }),
    });
    assert.equal(competingSave.status, 200);
    expectConflict = true;
    await backendDev.uncheck();
    await text('Preferences changed elsewhere. Showing the current selection.');
    await median('37.2 days');
    expectConflict = false;
    assert.ok(await backendDev.isChecked());
    assert.equal((await trace()).lines.length, 1);

    // Mobile uses an overlay and leaves the chart at its full available width.
    await page.reload();
    await median('37.2 days');
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileWidth = await chartWidth();
    await toggleFilters.click();
    await filters.waitFor({ state: 'hidden' });
    await toggleFilters.click();
    assert.equal(await filters.evaluate(el => getComputedStyle(el).position), 'absolute');
    assert.ok(await filters.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight + 1));
    await screenshot('filters-mobile', 390, 844);
    await backendDev.press('Escape');
    await filters.waitFor({ state: 'hidden' });
    assert.equal(await chartWidth(), mobileWidth);
    assert.ok(await toggleFilters.evaluate(el => el === document.activeElement));
    await saved();
    await subset('2025-05-01', '2025-06-30', 100);
    assert.equal(calls(), filterCalls);
    await page.setViewportSize({ width: 1440, height: 900 });
    await subset('2024-12-25', '2024-12-25', 10);
    await hoverPoint(0);
    await cardKey('EX-910');
    assert.equal(await popup.locator('.issue-pager span').textContent(), '1 of 10');
    await capture('06-overlap-hover');
    await popup.getByRole('button', { name: 'Next issue' }).click();
    await cardKey('EX-911');
    assert.equal(await popup.locator('.issue-pager span').textContent(), '2 of 10');
    await clickPoint(0);
    const group = popup.and(page.getByRole('dialog', { name: 'Choose an issue' }));
    await group.getByRole('button', { name: /EX-917/ }).waitFor();
    assert.equal(await group.locator('.issue-group-list button').count(), 8);
    assert.equal(await group.getByText('10 issues', { exact: true }).count(), 1);
    await capture('07-overlap-chooser');
    await group.getByRole('button', { name: 'Next page' }).click();
    await group.getByRole('button', { name: /EX-919/ }).click();
    await detailKey('EX-919');
    await closeDrawer.click();
    await drawer.waitFor({ state: 'hidden' });
    await clickPoint(0);
    await group.getByRole('button', { name: /EX-910/ }).click();
    await detailKey('EX-910');
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'hidden' });
    for (let id = 912; id <= 918; id++) {
      await clickPoint(0);
      if (id === 918) await group.getByRole('button', { name: 'Next page' }).click();
      await group.getByRole('button', { name: new RegExp('EX-' + id) }).click();
      await detailKey('EX-' + id);
      await closeDrawer.click();
      await drawer.waitFor({ state: 'hidden' });
    }
    await clickPoint(0);
    await page.mouse.click(10, 10);
    await group.waitFor({ state: 'hidden' });
    await clickPoint(0);
    await group.waitFor();
    await page.keyboard.press('Escape');
    await group.waitFor({ state: 'hidden' });
    await chart.focus();
    await chart.press('ArrowRight');
    await cardKey('EX-910');
    await chart.press('ArrowRight');
    await cardKey('EX-911');
    await chart.press('Enter');
    await detailKey('EX-911');
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'hidden' });
    assert.ok(await chart.evaluate(el => el === document.activeElement));

    await subset('2024-12-26', '2024-12-26', 4);
    if (!(await filters.isVisible())) await toggleFilters.click();
    await setGroup('Cycle time statuses', true);
    await cycleStatus('All').click();
    await subset('2024-12-26', '2024-12-26', 4);
    await saved();
    const releaseCard = Promise.withResolvers();
    const firstCardUrl = url => url.pathname.endsWith('/issue') &&
      url.searchParams.get('issueId') === '920' && url.searchParams.get('view') === 'card';
    await page.route(firstCardUrl, async route => {
      await releaseCard.promise;
      await route.continue().catch(() => {});
    }, { times: 1 });
    const lowerLeftStart = await cursorAt(1);
    const lowerRightStart = await cursorAt(0);
    const beforeHover = issues;
    await page.mouse.move(lowerLeftStart.x, lowerLeftStart.y);
    await page.mouse.move(lowerRightStart.x, lowerRightStart.y);
    await hideCard();
    await page.waitForTimeout(170);
    assert.equal(issues, beforeHover, 'Passing across points should not load intermediate cards');
    const heldCard = page.waitForRequest(req => firstCardUrl(new URL(req.url())));
    await hoverPoint(1);
    const heldUrl = (await heldCard).url();
    const aborted = page.waitForEvent('requestfailed', req => req.url() === heldUrl);
    const lowerRight = await hoverPoint(0);
    await cardKey('EX-922');
    assert.match((await aborted).failure().errorText, /ABORTED/);
    releaseCard.resolve();
    await assertPlacement(lowerRight);
    assert.equal(await popup.locator('.issue-total').textContent(), '0m');
    assert.equal(await popup.locator('.issue-summary').textContent(), 'Literal <strong data-fixture-markup>Jira summary</strong>');
    assert.equal(await popup.locator('[data-fixture-markup]').count(), 0);
    await capture('05-bottom-edge');
    await clickPoint(0);
    await detailKey('EX-922');
    assert.match(await bars.first().textContent(), /0m · 0\.0%/);
    assert.equal(await drawer.locator('.issue-summary').textContent(), 'Literal <strong data-fixture-markup>Jira summary</strong>');
    assert.equal(await drawer.locator('[data-fixture-markup]').count(), 0);
    await closeDrawer.click();
    await drawer.waitFor({ state: 'hidden' });

    await page.setViewportSize({ width: 1280, height: 800 });
    const lowerLeft = await hoverPoint(1);
    await cardKey('EX-920');
    await assertPlacement(lowerLeft);
    assert.ok(await popup.locator('.issue-summary').evaluate(el => el.scrollHeight > el.clientHeight));
    assert.equal(await popup.locator('.issue-card-times li').count(), 26);
    assert.match(await popup.locator('.issue-popup-body').textContent(), /No priority/);
    assert.ok(await popup.evaluate(el => el.scrollHeight > el.clientHeight));
    await capture('02-long-summary');
    const scrollCard = await popup.boundingBox();
    await page.mouse.move(scrollCard.x + scrollCard.width / 2, scrollCard.y + scrollCard.height / 2, { steps: 4 });
    await page.mouse.wheel(0, 250);
    await page.waitForFunction(() => document.querySelector('.issue-popup:popover-open')?.scrollTop > 0);
    await clickPoint(1);
    await detailKey('EX-920');
    assert.match(await drawer.locator('.issue-summary').textContent(), /Full summary ends here\./);
    assert.equal(await drawer.locator('dd').last().textContent(), '1');
    assert.match(await bars.last().textContent(), /<1m · <0\.1%/);
    assert.equal(await history.count(), 500);
    assert.equal(await history.filter({ hasText: 'BACKEND DEV (101)' }).count(), 249);
    assert.match(await history.nth(2).textContent(), /Done.*Excluded · Completion status/);
    await history.nth(2).evaluate(el => el.scrollIntoView({ block: 'center' }));
    await capture('11-reopened-history');
    await drawer.getByRole('button', { name: 'Load more history' }).click();
    await history.nth(525).waitFor();
    assert.equal(await history.count(), 526);
    assert.match(await history.last().textContent(), /Current at snapshot/);
    const sameDay = await history.locator('time').evaluateAll(elements => elements.find(el =>
      /^\d\d:\d\d$/.test(el.textContent))?.dateTime);
    assert.ok(sameDay && Number.isFinite(Date.parse(sameDay)), 'A shortened same-day time preserves the exact timestamp');
    assert.ok(await history.nth(500).evaluate(el => {
      const { top, bottom } = el.getBoundingClientRect();
      const heading = el.closest('dialog').querySelector('.drawer-heading');
      return el === document.activeElement && top >= heading.getBoundingClientRect().bottom && bottom <= innerHeight;
    }));
    await history.last().evaluate(el => el.scrollIntoView({ block: 'nearest' }));
    assert.ok(await history.last().evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
    await history.first().evaluate(el => el.scrollIntoView({ block: 'nearest' }));
    assert.ok(await history.first().evaluate(el => el.getBoundingClientRect().top >=
      el.closest('dialog').querySelector('.drawer-heading').getBoundingClientRect().bottom));
    await closeDrawer.click();
    await drawer.waitFor({ state: 'hidden' });
    const upperLeft = await hoverPoint(2);
    await cardKey('EX-921');
    await assertPlacement(upperLeft);
    await capture('04-left-edge');
    await page.setViewportSize({ width: 1270, height: 800 });
    const dpr = await page.context().newCDPSession(page);
    await dpr.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
    await page.waitForFunction(() => {
      const el = document.querySelector('.jira-analytics canvas');
      return devicePixelRatio === 2 && el.width === el.clientWidth * 2;
    });
    await hideCard();
    const upperRight = await hoverPoint(3);
    await cardKey('EX-923');
    await assertPlacement(upperRight);
    if (process.env.ANALYTICS_ISSUE_SCREENSHOTS) {
      const { data } = await dpr.send('Page.captureScreenshot');
      const png = Buffer.from(data, 'base64');
      assert.equal(png.readUInt32BE(16), 2560);
      writeFileSync(join(process.env.ANALYTICS_ISSUE_SCREENSHOTS, '03-right-edge-dpr2.png'), png);
    }
    await dpr.send('Emulation.clearDeviceMetricsOverride');
    await dpr.detach();
    await hideCard();

    await page.setViewportSize({ width: 390, height: 844 });
    if (await filters.isVisible()) await toggleFilters.click();
    const touch = await page.context().newCDPSession(page);
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    async function tapPoint(index) {
      const point = await cursorAt(index);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    await tapPoint(1);
    await detailKey('EX-920');
    assert.ok(await drawer.evaluate(el => el.getBoundingClientRect().width === innerWidth &&
      el.scrollWidth <= el.clientWidth));
    await capture('13-mobile-drawer');
    await closeDrawer.click();
    await drawer.waitFor({ state: 'hidden' });
    await subset('2024-12-25', '2024-12-25', 10);
    await tapPoint(0);
    await group.getByRole('button', { name: /EX-910/ }).click();
    await detailKey('EX-910');
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await touch.detach();
    assert.equal(calls(), filterCalls);

    // A project navigation tears down the open dialog with the old chart.
    await page.goto(url);
    await drawer.waitFor({ state: 'hidden' });
    await expectSample(4);
    await page.goto(origin + '/#project/' + other.id + suffix);
    await expectSample(10);
    await page.setViewportSize({ width: 1440, height: 900 });
    await subset('2025-07-01', '2025-07-01', 1);
    await clickPoint(0);
    await detailKey('EX-900');
    const revokeLocally = async route => {
      const response = await route.fetch();
      const state = await response.json();
      await route.fulfill({ response, json: { ...state, accessState: 'restricted', hasCatalog: false,
        lastSuccess: undefined, snapshotRevision: undefined, criteriaRevision: undefined } });
    };
    await page.route('**/jira-analytics/state', revokeLocally);
    await text('Insufficient permissions.');
    assert.equal(await drawer.count(), 0);
    assert.equal(await chart.count(), 0);
    assert.equal(calls(), filterCalls);
    await page.unroute('**/jira-analytics/state', revokeLocally);
    await page.reload();
    await expectSample(1);
    await clickPoint(0);
    await detailKey('EX-900');
    expectAccessError = true;
    await services.plugins.setEnabled('jira-analytics', false);
    await panel.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.analytics-issue-drawer').count(), 0);
    await services.plugins.setEnabled('jira-analytics', true);
    await page.reload();
    await page.goto(origin + '/#project/' + other.id + suffix);
    await expectSample(1);
    expectAccessError = false;
    // H1: move an issue by its stable ID, then verify every local view and a cold restart.
    const moved = issue(950, 2, Date.UTC(2025, 6, 1, 15));
    jira.rows.push(moved);
    const analyticsPath = origin + '/api/projects/' + other.id + '/plugins/jira-analytics/';
    const readState = async () => (await fetch(analyticsPath + 'state')).json();
    const readPoints = async state => (await fetch(analyticsPath + 'points?' + new URLSearchParams({
      snapshotRevision: state.snapshotRevision, criteriaRevision: state.criteriaRevision,
      start: '2025-07-01T00:00:00.000Z', end: '2025-07-02T00:00:00.000Z',
    }))).json();
    const issueUrl = (data, issueId) => analyticsPath + 'issue?' + new URLSearchParams({
      snapshotRevision: data.snapshotRevision, criteriaRevision: data.criteriaRevision, issueId, view: 'card',
    });
    await refresh();
    await expectSample(2);
    const published = await readState();
    const twoPoints = await readPoints(published);
    assert.deepEqual(twoPoints.items.map(row => row[0]), ['900', '950']);
    assert.equal((await fetch(issueUrl(twoPoints, '950'))).status, 200);
    assert.equal(await metrics.nth(1).textContent(), '2 days');
    assert.equal((await trace()).arcs.length, 2);
    await chart.press('ArrowLeft');
    await cardKey('EX-950');
    await chart.press('Enter');
    await detailKey('EX-950');
    await closeDrawer.click();
    await drawer.waitFor({ state: 'hidden' });

    moved.fields.project.id = '999';
    const beforeMove = calls();
    await refresh();
    await expectSample(1);
    const movedState = await readState();
    assert.equal(movedState.attempt.status, 'succeeded');
    assert.equal(movedState.snapshotRevision, movedState.attempt.resultRevision);
    assert.notEqual(movedState.snapshotRevision, published.snapshotRevision);
    assert.ok(jira.calls.slice(beforeMove).some(call => call.path === 'issue/bulkfetch' && call.body.issueIdsOrKeys.includes('950')));
    const analyticsFiles = join(root, 'plugins/jira-analytics');
    const snapshot = readdirSync(analyticsFiles).filter(name => name.startsWith('snapshot-'))
      .map(name => JSON.parse(readFileSync(join(analyticsFiles, name), 'utf8')))
      .find(data => data.revision === movedState.snapshotRevision);
    assert.ok(snapshot && snapshot.issues.every(row => row.issueId !== '950'));
    async function verifyAfterMove() {
      await expectSample(1);
      const state = await readState();
      assert.equal(state.snapshotRevision, movedState.snapshotRevision);
      const data = await readPoints(state);
      assert.deepEqual(data.items.map(row => row[0]), ['900']);
      const remaining = await (await fetch(issueUrl(data, '900'))).json();
      assert.equal(remaining.totalMs, data.items[0][2]);
      assert.equal((await fetch(issueUrl(data, '950'))).status, 409);
      const stats = await metrics.allTextContents();
      assert.ok(stats[1] !== '2 days' && stats.slice(1).every(value => value === stats[1]));
      await page.mouse.move(0, 0);
      assert.equal((await trace()).arcs.length, 1);
      await hoverPoint(0);
      await cardKey('EX-900');
    }
    await verifyAfterMove();
    const afterMove = calls();
    await tab('Meetings').click();
    await tab('Analytics').click();
    await verifyAfterMove();
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    await services.close();
    controller = new Controller(root, () => assert.fail('Unexpected recording'));
    createServer(controller);
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    await page.reload();
    await verifyAfterMove();
    assert.equal(calls(), afterMove);

    const write = ScopedStore.prototype.write;
    try {
      ScopedStore.prototype.write = function (path, value, durable) {
        if (path.at(-1)?.startsWith('state-') && value.attempt?.status === 'succeeded')
          throw new Error('Injected attempt metadata write failure');
        return write.call(this, path, value, durable);
      };
      await refresh();
      await text('Jira data was saved. Some local refresh details could not be updated.');
      await expectSample(1);
      const refreshed = await readState();
      assert.equal(refreshed.attempt.status, 'succeeded');
      assert.equal(refreshed.snapshotRevision, refreshed.attempt.resultRevision);
      await screen('refresh-metadata-warning');
    } finally { ScopedStore.prototype.write = write; }

    const old = await chart.elementHandle();
    await hoverPoint(0);
    await cardKey('EX-900');
    const beforeRevoke = issues;
    // Refresh confirms access loss via the mock Jira transport.
    jira.override = () => new Response(null, { status: 403 });
    await refresh();
    await text('Insufficient permissions.');
    assert.equal(await chart.count(), 0);
    assert.ok(await old.evaluate(el => !el.isConnected && !el.width && !el.hasAttribute('aria-label')));
    assert.equal(await popup.count(), 0);
    assert.equal(issues, beforeRevoke);
    // D4: re-open a confirmed linked project that has one observed status.
    jira.override = undefined;
    const recovery = controller.projects.create('Setup recovery');
    const recoveryUrl = origin + '/#project/' + recovery.id + suffix;
    const recoveryApi = origin + '/api/projects/' + recovery.id + '/plugins/jira-analytics/';
    await services.plugins.setEnabled('jira', true);
    assert.equal((await fetch(origin + '/api/projects/' + recovery.id + '/jira', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'EX' }),
    })).status, 200);
    await services.plugins.setEnabled('jira', false);
    const fullGroups = jira.groups;
    jira.groups = [];
    jira.rows = [issue(1, 1, now - 2 * day)];
    await page.goto(recoveryUrl);
    await button('Load project settings').click();
    await button('Use this project').click();
    const shortage = 'At least two statuses are needed to select completion and separate cycle time statuses.';
    await text(shortage);
    assert.ok(await button('Load Jira data').isDisabled());
    await screen('setup-incomplete-statuses');
    const beforeReopen = calls();
    await tab('Meetings').click();
    await tab('Analytics').click();
    await text(shortage);
    assert.equal(calls(), beforeReopen);
    const extra = Array.from({ length: 1001 }, (_, i) => ({
      ...fullGroups[0].statuses[0], id: String(2000 + i), name: 'Stage ' + (2000 + i),
    }));
    jira.groups = fullGroups;
    jira.groups[0].statuses.push(...extra);
    await button('Load project settings').click();
    assert.equal(calls(), beforeReopen);
    await button('Load project settings').click();
    await button('Use this project').click();
    const initialWork = cycle.getByRole('checkbox', { name: 'BACKEND DEV (101)', exact: true });
    await initialWork.check();
    await panel.locator('button:enabled', { hasText: 'Load Jira data' }).waitFor();
    assert.ok(await done.isChecked());
    assert.equal(await panel.getByText(shortage, { exact: true }).count(), 0);

    // D6: a new over-limit choice stays in the editor, and a legacy choice can be reduced.
    const prefsPath = readdirSync(analyticsFiles).filter(name => name.startsWith('prefs-'))
      .map(name => join(analyticsFiles, name))
      .find(name => JSON.parse(readFileSync(name, 'utf8')).identity.maProjectId === recovery.id);
    assert.ok(prefsPath);
    const prefs = JSON.parse(readFileSync(prefsPath, 'utf8'));
    const limit = 'Select at most 1000 completion statuses.';
    const additional = completion.getByRole('checkbox', { name: 'Stage 3000', exact: true });
    const extraIds = extra.map(status => status.id);
    writeFileSync(prefsPath, JSON.stringify({ ...prefs, completionIds: extraIds.slice(0, -1) }));
    await page.reload();
    await panel.locator('button:enabled', { hasText: 'Load Jira data' }).waitFor();
    const beforeLimit = { puts, calls: calls(), posts };
    await additional.check();
    await text(limit);
    assert.ok(await button('Load Jira data').isDisabled());
    await panel.getByText(limit, { exact: true }).scrollIntoViewIfNeeded();
    await screen('completion-status-limit');
    await additional.uncheck();
    await panel.locator('button:enabled', { hasText: 'Load Jira data' }).waitFor();
    assert.equal(puts, beforeLimit.puts + 1);
    writeFileSync(prefsPath, JSON.stringify({ ...prefs, completionIds: extraIds }));
    await page.reload();
    await text(limit);
    assert.ok(await button('Load Jira data').isDisabled());
    assert.ok(await additional.isChecked());
    await additional.uncheck();
    await panel.locator('button:enabled', { hasText: 'Load Jira data' }).waitFor();
    assert.equal((await (await fetch(recoveryApi + 'state')).json()).prefs.completionIds.length, 1000);
    assert.equal(calls(), beforeLimit.calls);
    assert.equal(posts, beforeLimit.posts);
    // D5: an unverified Epic classification is visible and can be selected explicitly.
    const recoverState = await (await fetch(recoveryApi + 'state')).json();
    assert.equal((await fetch(recoveryApi + 'preferences', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: recoverState.prefsRevision, catalogRevision: recoverState.catalogRevision,
        patch: { completionIds: ['8'] } }),
    })).status, 200);
    jira.groups[0].statuses = jira.groups[0].statuses.filter(status => Number(status.id) < 2000);
    const uncertain = issue(2, 4, now - 2 * day, 4);
    for (const type of [jira.types[3], jira.groups[3], uncertain.fields.issuetype]) delete type.hierarchyLevel;
    jira.rows.push(uncertain);
    jira.override = ({ path, params }) => path === 'issuetype/project' && params.has('level')
      ? new Response(null, { status: 404 }) : undefined;
    await page.reload();
    await button('Load Jira data').click();
    await expectSample(1);
    if (!await filters.isVisible()) await button('Filters').click();
    const unknownType = filterBox('Issue types', 'Custom · Epic status unverified');
    assert.equal(await unknownType.isChecked(), false);
    await unknownType.scrollIntoViewIfNeeded();
    await screen('type-classification-unverified');
    await unknownType.check();
    await expectSample(2);
    assert.deepEqual(errors, []);
    console.log('Jira Analytics passed with ' + calls() + ' mock Jira requests, ' + posts + ' sync submissions and ' + points + ' local points pages.');
  } catch (e) {
    if (page) console.error(await page.locator('.jira-analytics').allTextContents(), { calls: calls(), polls, points, posts });
    throw e;
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
    await services.close();
    rmSync(root, { force: true, recursive: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
