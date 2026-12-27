const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { Controller } = require('../dist/src/core/meetings/controller');
const { Scheduler } = require('../dist/src/core/scheduling/schedules');
const { Projects } = require('../dist/src/core/projects/projects');
const { composeServices } = require('../dist/src/server/composition');
const { createApp } = require('../dist/src/server/app');

async function run() {
  const root = mkdtempSync(join(tmpdir(), 'ma-jira-additional-'));
  const projectId = new Projects(root).create('PIM').id;
  const dir = join(root, 'recordings', 'daily');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.json'), JSON.stringify({ id: 'daily', projectId, status: 'completed',
    meetingName: 'Daily', botName: 'Assistant', createdAt: '2025-01-01T10:00:00Z', files: [] }));
  const controller = new Controller(root, () => assert.fail('Unexpected recording'));
  const scheduler = new Scheduler(root, controller);
  const calls = [];
  const project = { id: '27', key: 'PIM', name: 'Cards' };
  const services = composeServices(controller, { schedules: () => scheduler.list(), jiraFetch: async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path.endsWith('/statuses')) return Response.json([{ id: '1', name: 'Task', statuses: [
      { id: '106', name: 'Проверка' }, { id: '101', name: 'Development' }] }]);
    if (path.endsWith('/search/jql')) {
      assert.equal(init.method, 'POST');
      assert.match(JSON.parse(init.body).jql, /^project = 27 AND /);
      return Response.json({ isLast: true, issues: [{ id: '42', key: 'PIM-42', fields: {
        summary: 'Import', project, status: { id: '106', name: 'Проверка' }, issuetype: { name: 'Task' },
      } }] });
    }
    return Response.json(project);
  } });
  let server, browser;
  try {
    await services.ready;
    await services.plugins.setEnabled('jira', true);
    await services.plugins.route('jira', 'connection', '', 'PUT', async () => ({
      baseUrl: 'https://fixture.atlassian.net', email: 'test@example.invalid', apiToken: 'test-token',
    }));
    await services.plugins.route('jira', 'project-link', '', 'PUT', async () => ({ projectId, key: 'PIM' }));
    server = createApp(controller, { publicDir: join(__dirname, '../public'), scheduler, services });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(base + '/#schedule');
    await page.locator('#add-schedule').click();
    await page.locator('#schedule-name').fill('PIM Daily');
    await page.locator('#schedule-url').fill('https://zoom.us/j/12345678901');
    await page.getByText('Mon', { exact: true }).click();
    await page.locator('#schedule-project').selectOption(projectId);
    const enabled = page.getByLabel('Fetch additional issues from Jira');
    assert.equal(await enabled.isChecked(), false);
    assert.equal(calls.length, 1);
    await enabled.check();
    await page.getByRole('button', { name: 'Load statuses' }).click();
    await page.getByLabel('Проверка').check();
    await page.getByLabel('Use in Meeting Summary').check();
    await page.getByLabel('Use in Issue Insights').check();
    async function fit() {
      for (const width of [1280, 360]) {
        await page.setViewportSize({ width, height: 800 });
        assert.ok(await page.locator('.jira-additional:visible').evaluate(el =>
          el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1));
      }
    }
    await fit();
    await page.locator('#save-schedule').click();
    await page.locator('#schedule-form').waitFor({ state: 'hidden' });
    assert.deepEqual(scheduler.list()[0].jiraAdditional.statusIds, ['106']);
    await page.goto(base + '/#meeting/daily/plugin-jira-issues');
    await page.getByText('Additional Jira issues', { exact: true }).click();
    await page.getByLabel('Issue selection').selectOption('jql');
    await page.getByLabel('Custom JQL').fill('status = 106 OR status = 101');
    await page.getByLabel('Use in Meeting Summary').check();
    assert.equal(calls.length, 3);
    await page.getByRole('button', { name: 'Check query' }).click();
    await page.getByText(/Query accepted/).waitFor();
    await page.getByRole('button', { name: 'Review fetch' }).click();
    await page.getByText(/project = 27 AND/).waitFor();
    await fit();
    await page.getByRole('button', { name: 'Fetch and use manual snapshot' }).click();
    await page.getByText(/Manual · Completed · 1/).waitFor();
    assert.equal(calls.length, 5);
    assert.ok(!page.url().includes('106'));
    assert.deepEqual(errors, []);
    console.log('Additional Jira schedule and historical manual selection passed at 360 and 1280 px.');
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await services.close();
    rmSync(root, { force: true, recursive: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
