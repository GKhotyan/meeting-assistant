require('tsx/cjs');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { archive, prepared, provision } = require('./issue-insights/application.ts');
const { ok } = require('./issue-insights/fixture.ts');
const { issue, range, day } = require('./plugins/jira-analytics-fixtures.ts');
const { createApp } = require('../src/server/app.ts');
const { Scheduler } = require('../src/core/scheduling/schedules.ts');

const story = [
  ['decision', 'Согласована выгрузка ограничений отдельным листом Excel.'],
  ['requirement_change', 'Keep the original column order in the export.'],
  ['open_question', 'Should empty rows be included?'],
  ['clarification', 'Пустые строки пропускаем.'],
  ['dependency', 'Validation depends on sample files from the partner.'],
  ['progress', 'Готова проверка обязательных полей.'],
  ['blocker', 'Тестирование остановлено до получения примеров файлов.'],
  ['action_item', 'Request a sample with missing columns.'],
  ['resolution', 'Партнёр прислал примеры, тестирование возобновили.'],
  ['risk', 'Возможны проблемы с обработкой больших файлов.'],
  ['other', 'The release notes now include a sample export.'],
];

(async () => {
  const root = mkdtempSync(join(tmpdir(), 'cycle-insights-'));
  const files = archive(root, 7);
  const { jira, dirs, mids, project } = files;
  jira.rows[0].fields.summary = 'Validate Excel imports and export restrictions';
  jira.rows.push(issue(1235, 3, range.startMs + 15 * day), issue(1236, 6, range.startMs + 20 * day));
  jira.rows[1].fields.summary = 'Update the account settings page';
  jira.rows[2].fields.summary = 'Review file validation rules';
  for (const [i, date] of ['06-23', '06-30', '07-06', '07-10', '07-13', '08-02', '07-17'].entries()) {
    const path = join(dirs[i], 'session.json');
    const session = JSON.parse(readFileSync(path));
    session.createdAt = session.endedAt = '2026-' + date + 'T12:00:00Z';
    session.files[0].startedAtMs = Date.parse(session.createdAt);
    writeFileSync(path, JSON.stringify(session));
  }
  const app = files.start();
  const { services, controller, plugins, api } = app;
  const server = createApp(controller, { publicDir: join(__dirname, '../public'), services, scheduler: new Scheduler(root, controller) });
  let browser;
  try {
    await services.ready;
    const access = await provision(app, project);
    const long = 'БезПробелов'.repeat(40) + ' ' + 'LongIdentifier'.repeat(50) + ' <img src=x onerror=alert(1)>';
    for (const [i, mid] of mids.entries()) {
      const cmd = await prepared(api, access, mid);
      const large = i === 6;
      if (large) Object.assign(cmd.packet.mentions[0].resolution, { issueId: '1236', verifiedKey: 'EX-1236' });
      const rows = large ? Array.from({ length: 65 }, (_, j) => ['progress', j === 64 ? long : 'Validation example ' + (j + 1)]) :
        story.slice(i * 2, i * 2 + 2);
      cmd.packet.observations = rows.map(([kind, body], j) => ({
        ...cmd.packet.observations[0], oid: 'o' + String(rows.length - j).padStart(3, '0'), kind, body,
      }));
      await ok(api.saveMeetingResult(cmd));
    }
    const state = await plugins.routeProject('jira-analytics', 'state', project);
    await plugins.routeProject('jira-analytics', 'preferences', project, 'PUT', async () => ({
      expectedRevision: state.prefsRevision, catalogRevision: state.catalogRevision,
      patch: { period: { preset: 'custom', startDate: '2026-07-01', endDate: '2026-07-31' } },
    }));
    const calls = jira.calls.length;
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, timezoneId: 'UTC' });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    let reads = 0, hold, fail = false;
    const history = r => r.url().includes('/meeting-insights?');
    await page.route('**/*', async route => {
      const request = route.request();
      if (new URL(request.url()).origin !== origin) { errors.push('External request'); return route.abort(); }
      if (history(request)) {
        reads++;
        if (fail) return route.fulfill({ status: 503, body: 'private diagnostics' });
        if (hold) {
          const delay = hold;
          hold = undefined;
          const response = await route.fetch();
          delay.started.resolve();
          await delay.release.promise;
          return route.fulfill({ response });
        }
      }
      return route.continue();
    });
    await page.addInitScript(() => {
      const proto = CanvasRenderingContext2D.prototype;
      const { arc, fill, stroke } = proto;
      proto.arc = function (x, y, ...args) {
        if (this.canvas.closest('.jira-analytics')) {
          (this.canvas.dots ??= new Map()).set(x, y);
          this.dot = { x };
        }
        return arc.call(this, x, y, ...args);
      };
      proto.fill = function (...args) {
        if (this.dot) this.dot.fill = [this.fillStyle, this.globalAlpha];
        return fill.apply(this, args);
      };
      proto.stroke = function (...args) {
        if (this.dot?.fill) (this.canvas.markers ??= new Map()).set(this.dot.x,
          { fill: this.dot.fill, stroke: this.globalAlpha, outlineWidth: this.lineWidth });
        this.dot = undefined;
        return stroke.apply(this, args);
      };
    });
    await page.goto(origin + '/#project/' + project + '/plugin/jira-analytics/analytics');
    const chart = page.locator('.jira-analytics canvas');
    const dialog = page.locator('.analytics-issue-drawer[open]');
    const rows = dialog.locator('.issue-insights-list li');
    const close = async () => { await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' }); };
    const shot = async name => {
      assert.ok(await dialog.evaluate(el => [el, ...el.querySelectorAll('*')].every(e => !e.clientWidth || e.scrollWidth <= e.clientWidth + 1)));
      if (!process.env.CYCLE_INSIGHTS_SCREENSHOTS) return;
      mkdirSync(process.env.CYCLE_INSIGHTS_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.CYCLE_INSIGHTS_SCREENSHOTS, name + '.png') });
    };
    const point = async index => {
      await chart.scrollIntoViewIfNeeded();
      await page.waitForFunction(() => document.querySelector('.jira-analytics canvas')?.dots?.size >= 3);
      const [x, y] = await chart.evaluate((el, i) => [...el.dots].sort((a, b) => a[0] - b[0])[i], index);
      return { x, y };
    };
    const open = async index => {
      await chart.click({ position: await point(index) });
      await dialog.getByText('Status history').waitFor();
    };
    const legend = page.getByText('Darker outline · Meeting Insights', { exact: true });
    await legend.waitFor();
    await point(0);
    const styles = await chart.evaluate(el => [...el.markers].sort((a, b) => a[0] - b[0]).map(([, style]) => style));
    assert.equal(styles.length, 3);
    assert.equal(styles[0].stroke, 1);
    assert.equal(styles[2].stroke, 1);
    assert.ok(styles[1].stroke < styles[0].stroke);
    assert.deepEqual(styles.map(s => Number(s.outlineWidth.toFixed(1))), [1.8, .9, 1.8]);
    assert.deepEqual(styles[1].fill, styles[0].fill);
    assert.deepEqual(styles[2].fill, styles[0].fill);
    assert.match(await chart.getAttribute('aria-label'), /2 with Meeting Insights/);
    await chart.hover({ position: await point(0) });
    await page.locator('.issue-popup .issue-key').waitFor();
    assert.equal(reads, 0);
    await open(0);
    await rows.nth(10).waitFor();
    assert.equal(reads, 1);
    assert.deepEqual(await dialog.locator('h3').allTextContents(), ['Time by status', 'Status history', 'Meeting Insights']);
    assert.deepEqual(await rows.locator('strong').allTextContents(), ['Other', 'Resolution', 'Risk', 'Blocker', 'Action item',
      'Dependency', 'Progress', 'Open question', 'Clarification', 'Decision', 'Requirement change']);
    assert.equal(await rows.first().locator('time').textContent(), '2 Aug 2026');
    assert.equal(await rows.last().locator('time').textContent(), '23 Jun 2026');
    await shot('with-insights');
    await page.setViewportSize({ width: 390, height: 844 });
    await dialog.getByText('Meeting Insights').evaluate(e => e.scrollIntoView());
    await shot('mobile');
    await close();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.reload();
    const delay = hold = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    const aborted = page.waitForEvent('requestfailed', history);
    await open(0);
    await delay.started.promise;
    await close();
    const empty = page.waitForResponse(history);
    await open(1);
    await empty;
    delay.release.resolve();
    await aborted;
    assert.equal(await dialog.getByText('Meeting Insights').count(), 0);
    await shot('empty');
    await close();
    fail = true;
    await open(0);
    await dialog.getByText('Meeting insights are temporarily unavailable.').waitFor();
    assert.doesNotMatch(await dialog.innerText(), /private diagnostics/);
    await close();
    fail = false;
    await open(2);
    const more = dialog.getByRole('button', { name: 'Show more', exact: true });
    await more.waitFor();
    await more.scrollIntoViewIfNeeded();
    await shot('long-history');
    for (let i = 0; i < 4; i++) await more.click();
    await rows.nth(64).waitFor();
    assert.equal(await rows.count(), 65);
    assert.equal(new Set(await rows.allTextContents()).size, 65);
    assert.equal(await rows.locator('img').count(), 0);
    assert.ok((await rows.last().textContent()).includes(long));
    await page.setViewportSize({ width: 390, height: 844 });
    await rows.last().scrollIntoViewIfNeeded();
    await shot('long-text');
    await plugins.setEnabled('issue-insights', false);
    await rows.first().waitFor({ state: 'detached' });
    await legend.waitFor({ state: 'hidden' });
    assert.ok(await dialog.isVisible());
    await close();
    const count = reads;
    await page.reload();
    await open(0);
    assert.equal(reads, count);
    assert.equal(await rows.count(), 0);
    assert.equal(jira.calls.length, calls);
    assert.deepEqual(services.llmUsage.snapshot().models, []);
    assert.deepEqual(errors, []);
    console.log('Cycle Time meeting insights passed');
  } finally {
    await browser?.close();
    server.close();
    await services.close();
    rmSync(root, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
