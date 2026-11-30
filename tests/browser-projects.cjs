const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { Controller } = require('../dist/src/core/meetings/controller');
const { Scheduler } = require('../dist/src/core/scheduling/schedules');
const { createApp } = require('../dist/src/server/app');

(async () => {
  const root = mkdtempSync(join(tmpdir(), 'ma-projects-'));
  let browser, server, port = 0, scheduler;
  let clock = new Date('2026-10-26T06:59:00Z');
  const launches = [];
  const originals = new Map();

  function makeWorker() {
    const worker = new EventEmitter();
    worker.kill = () => {};
    worker.send = message => {
      if (message.type === 'start') launches.push({ worker, id: message.sessionId });
    };
    return worker;
  }
  function seed(name, day, scheduleId) {
    const id = randomUUID();
    const directory = join(root, 'recordings', id);
    mkdirSync(directory, { recursive: true });
    const createdAt = new Date(Date.UTC(2026, 8, day)).toISOString();
    const session = { id, meetingName: name, scheduleId, createdAt, endedAt: createdAt, botName: 'Assistant', status: 'completed', files: [] };
    const file = join(directory, 'session.json');
    originals.set(file, JSON.stringify(session));
    writeFileSync(file, originals.get(file));
    return id;
  }
  async function start() {
    const controller = new Controller(root, makeWorker);
    scheduler = new Scheduler(root, controller, () => clock);
    server = createApp(controller, { scheduler, publicDir: join(__dirname, '../public') });
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    port = server.address().port;
  }
  async function stop() {
    if (server?.listening) {
      const closing = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closing;
    }
  }

  try {
    // Seed the exact persisted inputs an installation already has before Projects.
    const oldScheduler = new Scheduler(root, new Controller(root, makeWorker), () => clock);
    const rule = { name: 'Обзор', meetingUrl: 'https://zoom.us/j/12345678901', weekdays: [1], time: '07:00', timeZone: 'UTC', recordingMode: 'audio' };
    const first = oldScheduler.create(rule);
    const other = oldScheduler.create({ ...rule, time: '09:00' });
    const historical = Array.from({ length: 12 }, (_, i) => seed('Обзор', i + 1, first.id)).reverse();
    seed('Обзор', 19, other.id);
    seed('Обзор', 20, other.id);
    const manual = seed('Обзор', 21);
    await start();
    const base = 'http://127.0.0.1:' + port;
    browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const button = name => page.getByRole('button', { name, exact: true });
    const tab = name => page.getByRole('tab', { name, exact: true });
    const history = page.locator('#project-history');
    const meetingHref = id => '#meeting/' + id + '/recording';
    const firstCard = page.locator('.schedule-card').filter({ hasText: '07:00' });
    const select = page.locator('#schedule-project');
    const assignment = page.locator('#meeting-project');
    async function createProject(name) {
      await tab('Projects').click();
      await page.locator('#project-name').fill(name);
      await button('Create project').click();
      await page.waitForURL(/#project\/[\w-]+$/);
      return page.url();
    }
    async function setSchedule(label, rename) {
      await tab('Schedule').click();
      await firstCard.getByRole('button', { name: 'Edit', exact: true }).click();
      await select.selectOption({ label });
      if (rename) await page.locator('#schedule-name').fill(rename);
      await button('Save meeting').click();
      await select.waitFor({ state: 'hidden' });
    }
    async function setMeeting(id, label) {
      await page.goto(base + '/' + meetingHref(id));
      const saved = page.waitForResponse(response => response.url().endsWith('/api/sessions/' + id + '/project') && response.request().method() === 'PUT');
      await assignment.selectOption({ label });
      assert.ok((await saved).ok());
    }
    async function expectHistory(url, expected) {
      await page.goto(url);
      // Re-open even if the page was already at this address after a server-side change.
      await page.reload();
      for (let offset = 0; offset < expected.length; offset += 10) {
        const links = expected.slice(offset, offset + 10).map(meetingHref);
        await page.waitForFunction(hrefs => {
          const anchors = [...document.querySelectorAll('#project-history a')];
          return JSON.stringify(anchors.map(a => a.hash.split('?')[0])) === JSON.stringify(hrefs);
        }, links);
        if (offset + 10 < expected.length) await button('Next').click();
      }
      if (!expected.length) {
        await page.getByText('No meetings in this project yet.', { exact: true }).waitFor();
        assert.equal(await history.locator('a').count(), 0);
      }
    }

    await page.goto(base);
    await tab('Meetings').focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await tab('Projects').evaluate(el => el === document.activeElement), true);
    await page.getByText('No projects yet.', { exact: true }).waitFor();
    assert.equal(await page.locator('#projects a').count(), 0);
    const a = await createProject('Проект А');
    await setSchedule('Проект А');
    await tab('Projects').click();
    await page.getByRole('link', { name: 'Проект А', exact: true }).click();
    assert.equal(page.url(), a);
    await expectHistory(a, historical);
    await history.locator('a').first().click();
    await page.getByRole('link', { name: /Edit schedule/i }).waitFor();
    await page.goBack();
    assert.ok(page.url().startsWith(a));
    clock = new Date('2026-10-26T07:00:05Z');
    await scheduler.tick();
    assert.equal(launches.length, 1);
    launches[0].worker.emit('message', { type: 'done', files: [] });
    launches[0].worker.emit('exit', 0, null);
    const all = [launches[0].id, ...historical];
    await expectHistory(a, all);

    const b = await createProject('Проект Б');
    await setSchedule('Проект Б', 'Новый обзор');
    await expectHistory(a, []);
    await expectHistory(b, all);
    await setSchedule('No project');
    await expectHistory(b, []);
    for (const [file, contents] of originals) assert.equal(readFileSync(file, 'utf8'), contents);
    await setMeeting(manual, 'Проект А');
    await expectHistory(a, [manual]);
    await setMeeting(manual, 'Проект Б');
    await expectHistory(a, []);
    await expectHistory(b, [manual]);
    await setMeeting(manual, 'No project');
    await expectHistory(b, []);
    await setSchedule('Проект А');
    await expectHistory(a, all);
    await button('Rename').click();
    await page.locator('#project-name').fill('Команда');
    await button('Save name').click();
    await page.getByRole('heading', { name: 'Команда', exact: true }).waitFor();
    assert.ok(page.url().startsWith(a));

    await page.goto(base + '/' + meetingHref(historical[0]));
    await page.getByRole('link', { name: /Edit schedule/i }).click();
    await page.locator('#schedule-project[data-loaded=true]').waitFor();
    assert.equal(await select.locator('option:checked').textContent(), 'Команда');
    await button('Cancel').click();
    page.once('dialog', dialog => dialog.accept());
    await firstCard.getByRole('button', { name: 'Delete schedule' }).click();
    await page.getByText('Schedule deleted. Existing recordings are kept.', { exact: true }).waitFor();
    await expectHistory(a, all);

    await page.goto('about:blank');
    await stop();
    await start();
    await expectHistory(a, all);
    await setMeeting(historical[0], 'Проект Б');
    await expectHistory(b, [historical[0]]);
    await expectHistory(a, all.filter(id => id !== historical[0]));
    await tab('Meetings').click();
    await button('Record a meeting').click();
    await page.locator('#meetingName').fill('Разовое обсуждение');
    await page.locator('#meetingUrl').fill(rule.meetingUrl);
    await page.locator('#record-project').selectOption({ label: 'Проект Б' });
    const started = page.waitForResponse(response => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
    await button('Join and record').click();
    assert.ok((await started).ok());
    assert.equal(launches.length, 2);
    launches[1].worker.emit('message', { type: 'done', files: [] });
    launches[1].worker.emit('exit', 0, null);
    await expectHistory(b, [launches[1].id, historical[0]]);
    assert.deepEqual(errors, []);
    console.log('PROJECTS_BROWSER_PASS: accumulated history, pagination, scheduler, manual changes, rename, navigation, deletion and restart');
  } finally {
    await browser?.close();
    await stop();
    rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
