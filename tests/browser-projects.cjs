const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { Controller } = require('../dist/src/core/meetings/controller');
const { Scheduler } = require('../dist/src/core/scheduling/schedules');
const { createApp } = require('../dist/src/server/app');
const { ProjectAnswerHistory } = require('../dist/src/core/projects/answer-history');

async function checkProjectPlugin(browser, a, b, meetingUrl) {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [], bundles = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/plugins/')) bundles.push(path);
  });
  // Supply an isolated fixture through a real allowlisted loader, only in this page.
  let enabled = false, revision = 0, catalogGate;
  await page.route('**/api/plugins', async route => {
    if (catalogGate) await catalogGate;
    await route.fulfill({ json: { plugins: [{
      id: 'transcript-statistics', name: 'Reports', version: '1', description: 'Fixture',
      enabled, status: enabled ? 'active' : 'disabled', activationRevision: revision,
      uiContributions: enabled ? [{ type: 'project-tab', id: 'sample', title: 'Sample' }] : [],
    }] } });
  });
  await page.route('**/plugins/transcript-statistics.js', route => route.fulfill({
    contentType: 'text/javascript', body: `
      window.runs = [];
      window.clicks = 0;
      export async function mountProject({ element, projectId, tabId, signal, api }) {
        const run = { aborted: false, cleaned: 0 };
        runs.push(run);
        const listener = () => clicks++;
        window.addEventListener('probe', listener);
        signal.addEventListener('abort', () => { run.aborted = true; }, { once: true });
        const { project } = await api('/api/projects/' + projectId, 'GET', undefined, signal);
        if (window.hold) {
          window.hold = false;
          await new Promise(resolve => { window.release = resolve; });
          element.textContent = 'Stale content';
        } else {
          element.textContent = tabId + ' ' + project.name;
        }
        return () => { run.cleaned++; window.removeEventListener('probe', listener); };
      }
    `,
  }));
  const tabs = page.locator('#project-tabs');
  const sample = tabs.getByRole('tab', { name: 'Sample' });
  const meetings = tabs.getByRole('tab', { name: 'Meetings', selected: true });
  const panel = page.getByRole('tabpanel', { name: 'Sample' });
  const suffix = '/plugin/transcript-statistics/sample';
  const refresh = async value => {
    enabled = value;
    revision++;
    await page.evaluate(() => PluginUI.refresh());
  };
  const focused = locator => locator.evaluate(el => el === document.activeElement);
  const show = name => panel.getByText('sample ' + name, { exact: true }).waitFor();
  const probe = () => page.evaluate(() => {
    window.clicks = 0;
    window.dispatchEvent(new Event('probe'));
    return window.clicks;
  });
  try {
    await page.goto(a);
    await meetings.waitFor();
    await page.waitForFunction(() => PluginUI.isReady());
    assert.deepEqual(await tabs.getByRole('tab').allTextContents(), ['Meetings', 'Overview']);
    const baseline = await tabs.screenshot({ animations: 'disabled' });
    await refresh(true);
    await sample.waitFor();
    assert.deepEqual(bundles, []);
    await sample.click();
    await page.waitForURL(a + suffix);
    await show('Проект А');
    assert.equal(await sample.getAttribute('aria-selected'), 'true');
    assert.equal(await focused(sample), true);
    assert.deepEqual(bundles, ['/plugins/transcript-statistics.js']);
    await page.goBack();
    await meetings.waitFor();
    assert.equal(await probe(), 0);
    await page.goForward();
    await show('Проект А');
    await sample.press('ArrowLeft');
    await page.locator('#project-overview').waitFor();
    assert.equal(await focused(tabs.getByRole('tab', { name: 'Overview' })), true);
    await page.keyboard.press('End');
    await show('Проект А');
    assert.equal(await focused(sample), true);
    await sample.press('Home');
    await meetings.waitFor();
    await meetings.press('ArrowLeft');
    await show('Проект А');
    assert.equal(await probe(), 1);
    await page.goto(b + suffix);
    await show('Проект Б');
    assert.equal(await probe(), 1);
    await page.goto(meetingUrl);
    await page.locator('#panel-meeting').waitFor();
    assert.equal(await probe(), 0);
    assert.ok(await page.evaluate(() => runs.length === 5 && runs.every(r => r.aborted && r.cleaned === 1)));

    let releaseCatalog;
    catalogGate = new Promise(resolve => { releaseCatalog = resolve; });
    await page.goto('about:blank');
    const loaded = page.waitForResponse(response => response.url().includes('/api/projects/') && response.url().includes('?page='));
    await page.goto(a + suffix);
    await loaded;
    assert.equal(page.url(), a + suffix);
    releaseCatalog();
    await show('Проект А');
    await refresh(false);
    await meetings.waitFor();
    assert.equal(page.url(), a);
    assert.equal(await focused(meetings), true);
    assert.equal(await sample.count(), 0);
    assert.equal(await probe(), 0);
    await meetings.evaluate(el => el.blur());
    assert.ok(baseline.equals(await tabs.screenshot({ animations: 'disabled' })), 'removing the fixture must restore the original tab strip');

    await refresh(true);
    await page.evaluate(() => { window.hold = true; });
    await sample.click();
    await page.waitForFunction(() => !!window.release);
    await refresh(false);
    await meetings.waitFor();
    await refresh(true);
    await sample.click();
    await show('Проект А');
    await page.evaluate(() => window.release());
    await page.waitForFunction(() => runs[1].cleaned === 1);
    assert.equal(await panel.textContent(), 'sample Проект А');
    assert.equal(await probe(), 1);
    // Both toggles occurred between polls. Only the activation revision changed.
    await refresh(true);
    await page.waitForFunction(() => runs.length === 4 && runs[2].cleaned === 1);
    await show('Проект А');
    assert.equal(await probe(), 1);
    await page.goto(a + '/plugin/unknown/sample');
    await meetings.waitFor();
    assert.equal(page.url(), a);
    assert.equal(await probe(), 0);
    assert.ok(await page.evaluate(() => runs.every(r => r.aborted && r.cleaned === 1)));
    // The second keystroke must win even while the first navigation is loading.
    let resume;
    const holdRequest = new Promise(resolve => { resume = resolve; });
    await page.route('**/api/projects/*?page=*', async route => {
      await holdRequest;
      await route.continue();
    }, { times: 1 });
    const pending = page.waitForRequest(request => request.url().includes('?page='));
    await meetings.press('End');
    await pending;
    await sample.press('ArrowLeft');
    resume();
    await page.waitForURL(a + '/overview');
    await page.locator('#project-overview').waitFor();
    assert.equal(await focused(tabs.getByRole('tab', { name: 'Overview' })), true);
    assert.equal(await probe(), 0);
    assert.deepEqual(bundles, ['/plugins/transcript-statistics.js', '/plugins/transcript-statistics.js']);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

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
  function seed(name, day, scheduleId, projectId) {
    const id = randomUUID();
    const directory = join(root, 'recordings', id);
    mkdirSync(directory, { recursive: true });
    const createdAt = typeof day === 'string' ? day : new Date(Date.UTC(2026, 8, day)).toISOString();
    const session = { id, meetingName: name, scheduleId, projectId, createdAt, endedAt: createdAt, botName: 'Assistant', status: 'completed', files: [] };
    const file = join(directory, 'session.json');
    originals.set(file, JSON.stringify(session));
    writeFileSync(file, originals.get(file));
    return id;
  }
  async function start(aiFetch) {
    const controller = new Controller(root, makeWorker);
    scheduler = new Scheduler(root, controller, () => clock);
    server = createApp(controller, { scheduler, aiFetch, publicDir: join(__dirname, '../public') });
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
    const page = await browser.newPage({ timezoneId: 'America/New_York', permissions: ['clipboard-read','clipboard-write'] });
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
    async function expectProjectCard(name) {
      const card = page.locator('#projects').getByRole('link', { name, exact: true });
      await card.waitFor();
      assert.equal(await card.evaluate(el => {
        const style = getComputedStyle(el);
        return [style.borderTopStyle, style.borderRightStyle, style.borderBottomStyle, style.borderLeftStyle]
          .every(side => side === 'solid') && parseFloat(style.borderTopLeftRadius) > 0;
      }), true, 'the project link should have a rounded border on all sides');
      return card;
    }
    async function createProject(name) {
      await tab('Projects').click();
      await page.locator('#project-name').fill(name);
      await button('Create project').click();
      const createdLink = await expectProjectCard(name);
      assert.equal(new URL(page.url()).hash, '#projects', 'creation must keep the Projects list open');
      assert.equal(await page.locator('#project-form').isVisible(), true);
      assert.equal(await page.locator('#project-name').inputValue(), '');
      await createdLink.click();
      await page.waitForURL(/#project\/[\w-]+$/);
      return page.url();
    }
    async function checkOverview(url, name) {
      const tabs = page.getByRole('tablist', { name: 'Project information' });
      const meetings = tabs.getByRole('tab', { name: 'Meetings', selected: true });
      const overview = tabs.getByRole('tab', { name: 'Overview' });
      const generate = button('Ask');
      await meetings.waitFor();
      await overview.click();
      await page.waitForURL(url + '/overview');
      await page.reload();
      await generate.waitFor();
      await page.getByRole('heading', { name, exact: true }).waitFor();
      assert.equal(await overview.getAttribute('aria-selected'), 'true');
      assert.equal(await history.isVisible(), false);
      await page.goBack();
      await meetings.waitFor();
      await page.goForward();
      await generate.waitFor();
    }
    async function setSchedule(label, rename) {
      await tab('Schedule').click();
      await firstCard.getByRole('button', { name: 'Edit', exact: true }).click();
      await select.selectOption({ label });
      if (rename) await page.locator('#schedule-name').fill(rename);
      await button('Save changes').click();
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
    await checkOverview(a, 'Проект А');
    await setSchedule('Проект А');
    await tab('Projects').click();
    const savedCard = await expectProjectCard('Проект А');
    await savedCard.press('Enter');
    await page.waitForURL(a);
    assert.equal(page.url(), a);
    await checkOverview(a, 'Проект А');
    await expectHistory(a, historical);
    await history.locator('a').first().click();
    await page.getByRole('link', { name: /Edit schedule/i }).waitFor();
    await page.goBack();
    await page.waitForURL(a + '/page/2');
    await history.locator('a').first().click();
    await page.getByRole('link', { name: 'Back to project' }).click();
    await page.waitForURL(a + '/page/2');
    await page.getByText('Page 2 of 2', { exact: true }).waitFor();
    clock = new Date('2026-10-26T07:00:05Z');
    await scheduler.tick();
    assert.equal(launches.length, 1);
    launches[0].worker.emit('message', { type: 'done', files: [] });
    launches[0].worker.emit('exit', 0, null);
    const all = [launches[0].id, ...historical];
    await expectHistory(a, all);

    const b = await createProject('Проект Б');
    await checkProjectPlugin(browser, a, b, base + '/' + meetingHref(manual));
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
    const projectLine = page.locator('#meeting-project-inherited');
    const projectLink = projectLine.getByRole('link', { name: 'Команда', exact: true });
    const editSchedule = projectLine.getByRole('link', { name: 'Edit schedule', exact: true });
    await projectLink.waitFor();
    for (const link of [projectLink, editSchedule]) {
      assert.match(await link.evaluate(element => getComputedStyle(element).display), /^(?:inline-)?flex$/);
      assert.ok((await link.boundingBox()).height >= 36);
    }
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 780 });
    assert.ok(await projectLine.evaluate(element => element.scrollWidth <= element.clientWidth));
    await page.setViewportSize(viewport);
    await projectLink.press('Enter');
    await page.waitForURL(a);
    await page.goBack();
    await editSchedule.press('Enter');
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
    await page.locator('#tab-now').click();
    await button('Record a meeting').click();
    await page.locator('#meetingUrl').fill(rule.meetingUrl);
    await page.locator('#record-project').selectOption({ label: 'Проект Б' });
    const started = page.waitForResponse(response => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
    await button('Join and record').click();
    const recordingResponse = await started;
    assert.ok(recordingResponse.ok());
    assert.equal((await recordingResponse.json()).meetingName, 'Meeting');
    assert.equal(launches.length, 2);
    launches[1].worker.emit('message', { type: 'done', files: [] });
    launches[1].worker.emit('exit', 0, null);
    await expectHistory(b, [launches[1].id, historical[0]]);
    // Exercise the real Overview route, project membership and LLM adapter together.
    const addProject = await page.request.post(base + '/api/projects', { data: { name: 'Release planning' } });
    assert.ok(addProject.ok());
    const overviewProject = await addProject.json();
    const addRule = await page.request.post(base + '/api/schedules', { data: {
      ...rule, name: 'Review', projectId: overviewProject.id, enabled: false,
    } });
    assert.ok(addRule.ok());
    const recurring = (await addRule.json()).id;
    const configured = await page.request.put(base + '/api/settings/ai', { data: {
      provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-key',
    } });
    assert.ok(configured.ok());
    await page.goto('about:blank');
    await stop();

    // March 8 is a 23-hour calendar day in the test browser's New York time zone.
    const startInstant = '2026-03-08T05:00:00.000Z';
    const endInstant = '2026-03-09T04:00:00.000Z';
    const weekly = seed('Weekly review', startInstant, recurring);
    const adHoc = seed('Design review', '2026-03-09T03:59:59.999Z', undefined, overviewProject.id);
    const pending = seed('Release review', '2026-03-08T19:00:00.000Z', recurring);
    const foreign = seed('Other review', startInstant, undefined, b.split('/').pop());
    const previous = seed('Earlier review', '2026-03-08T04:59:59.999Z', recurring);
    const next = seed('Later review', endInstant, recurring);
    seed('Review without a summary', '2026-03-12T15:00:00.000Z', recurring);
    const unusable = seed('Review with an invalid summary', '2026-03-13T15:00:00.000Z', recurring);
    writeFileSync(join(root, 'recordings', pending, 'summary.json'), '{"status":"completed","result":');
    writeFileSync(join(root, 'recordings', unusable, 'summary.json'), '{"status":"completed","result":{}}');
    const texts = new Map([
      [weekly, 'Команда внедрила проверку прав доступа. Доступ к тестовой среде был заблокирован, но его восстановили.'], [adHoc, 'Команда подготовила новый экран согласования. Проверка дизайна заблокирована: ревьюер ещё не назначен.'],
      [pending, 'Rollout date is undecided.'], [foreign, 'Unrelated product scope.'],
      [previous, 'Prior-day review.'], [next, 'Next-day review.'],
    ]);
    function saveSummary(id) {
      writeFileSync(join(root, 'recordings', id, 'summary.json'), JSON.stringify({
        status: 'completed', result: { provider: 'openai', model: 'gpt-4.1', prompt: '',
          createdAt: startInstant, transcriptHash: 'fixture-hash', text: texts.get(id) },
      }));
    }
    for (const id of texts.keys()) if (id !== pending) saveSummary(id);
    const statusQuestion = 'В двух-трёх предложениях опиши для внешнего статуса, чем занималась команда за выбранный период. Укажи конкретные работы и обойдись без внутренних деталей';
    const blockersQuestion = 'Какие блокеры возникали за выбранный период и какие из них удалось снять?';
    const statusAnswer = 'Команда внедрила проверку прав доступа и подготовила новый экран согласования. Доступ к тестовой среде восстановлен, проверка дизайна продолжается.';
    const blockersAnswer = '• Доступ к тестовой среде был заблокирован — доступ восстановлен.\n• Проверка дизайна заблокирована из-за отсутствия ревьюера — блокер пока не снят.';
    const prompts = [];
    let unsupportedCitation = false;
    let release, entered, fail = true;
    const waiting = new Promise(resolve => { release = resolve; });
    const inProvider = new Promise(resolve => { entered = resolve; });
    const aiTransport = async (_url, init) => {
      const { messages, response_format } = JSON.parse(init.body);
      assert.deepEqual(response_format, {type:'json_object'});
      assert.deepEqual(messages.map(m=>m.role), ['system','user'], 'one independent question without chat history');
      assert.match(messages[0].content,/language of the question/i);
      assert.match(messages[0].content,/external status/i);
      assert.match(messages[0].content,/blockers/i);
      assert.match(messages[0].content,/insufficient/i);
      const input = JSON.parse(messages[1].content);
      assert([statusQuestion, blockersQuestion].includes(input.question));
      prompts.push(input);
      if (fail) {
        entered();
        await waiting;
        fail = false;
        return new Response(null, { status: 503 });
      }
      const result = {
        answer: input.question === statusQuestion ? statusAnswer : blockersAnswer,
        meetingIds: unsupportedCitation ? [foreign] : [weekly, adHoc].filter(id=>input.meetings.some(m=>m.id===id)),
      };
      unsupportedCitation = false;
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }] });
    };
    await start(aiTransport);
    const overviewUrl = base + '/#project/' + overviewProject.id + '/overview';
    const overviewRequests = [];
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/overview'))
        overviewRequests.push(request.postDataJSON());
    });
    await page.clock.setFixedTime(new Date('2027-01-20T12:00:00Z'));
    await page.goto(overviewUrl);
    await page.reload();
    const generate = button('Ask');
    const question = page.getByLabel('Ask about this project', {exact:true});
    await generate.waitFor();
    await generate.click();
    assert.equal(overviewRequests.length,0,'empty question does not submit');
    await question.fill(statusQuestion);
    assert.equal(await page.getByLabel('Period', { exact: true }).locator('option:checked').textContent(), 'Last 7 days');
    assert.equal(overviewRequests.length, 0);
    assert.ok((await generateAndWait()).ok());
    assert.deepEqual(overviewRequests[0], {
      start: '2027-01-14T05:00:00.000Z', end: '2027-01-21T05:00:00.000Z', question: statusQuestion,
    });
    await page.getByLabel('Period', { exact: true }).selectOption({ label: 'Custom range' });
    async function selectDay(day) {
      await page.getByLabel('Start date', { exact: true }).fill(day);
      await page.getByLabel('End date', { exact: true }).fill(day);
    }
    async function generateAndWait() {
      const response = page.waitForResponse(r => r.url().endsWith('/overview') && r.request().method() === 'POST');
      await generate.click();
      return response;
    }
    await selectDay('2026-03-15');
    assert.equal(overviewRequests.length, 1);
    assert.ok((await generateAndWait()).ok());
    await page.getByText('No meetings in this period.', { exact: true }).waitFor();
    await selectDay('2026-03-12');
    assert.ok((await generateAndWait()).ok());
    await page.getByText('No saved summaries for this period.', { exact: true }).waitFor();
    await selectDay('2026-03-13');
    assert.ok((await generateAndWait()).ok());
    await page.locator('#overview-feedback').filter({ hasText: /No usable saved summaries.*Review with an invalid summary/ }).waitFor();
    assert.equal(prompts.length, 0);
    await selectDay('2026-03-08');
    const failing = generateAndWait();
    try {
      await page.getByText('Answering…', { exact: true }).waitFor();
      assert.equal(await generate.isDisabled(), true);
      await Promise.race([inProvider, failing.then(response => {
        throw new Error('Overview returned ' + response.status() + ' before calling the fixture provider.');
      })]);
    } finally { release(); }
    assert.equal((await failing).ok(), false);
    await page.locator('#overview-feedback').filter({ hasText: /try again|failed|could not/i }).waitFor();
    const success = await generateAndWait();
    assert.ok(success.ok());
    assert.match(success.request().postDataJSON().formVersion,/^[a-f0-9]{64}$/);
    assert.deepEqual(success.request().postDataJSON(), { formVersion:success.request().postDataJSON().formVersion, start: startInstant, end: endInstant, question: statusQuestion });
    const firstSaved=(await success.json()).historyEntry;
    const historyList=page.locator('#overview-history-list');
    const rows=historyList.locator('.overview-history-entry');
    const row=id=>historyList.locator('[data-entry-id="'+id+'"]');
    const active=()=>historyList.locator('.overview-history-body:not([hidden])');
    const historyPath='/api/projects/'+overviewProject.id+'/overview/history';
    const savedList=async()=>await(await page.request.get(base+historyPath)).json();
    await row(firstSaved.id).locator('.overview-answer').filter({hasText:statusAnswer}).waitFor();
    assert.equal(await row(firstSaved.id).locator('.overview-history-toggle').getAttribute('aria-expanded'),'true');
    await active().getByText('2 of 3 meetings included',{exact:true}).waitFor();
    const missingReviewWarning = 'Could not read saved summaries for: Release review.';
    await active().getByText(missingReviewWarning, {exact:true}).waitFor();
    assert.deepEqual(await active().locator('.overview-sources a').allTextContents(), ['Weekly review', 'Design review']);
    assert.equal(await active().locator('.overview-answer').innerText(),statusAnswer);
    await active().getByRole('button',{name:'Copy answer',exact:true}).click();
    await active().getByText('Answer copied.',{exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),statusAnswer);
    function checkPrompt(input, ids, expectedQuestion) {
      assert.deepEqual(Object.keys(input).sort(), ['meetings','question']);
      assert.equal(input.question,expectedQuestion);
      assert.deepEqual(input.meetings.slice().sort((a,b)=>a.id.localeCompare(b.id)),
        ids.map(id=>({id,summary:texts.get(id)})).sort((a,b)=>a.id.localeCompare(b.id)));
    }
    assert.equal(prompts.length,2,'provider failure and empty states did not create history');
    assert.equal((await savedList()).total,1);
    checkPrompt(prompts[1],[weekly,adHoc],statusQuestion);
    await question.fill(blockersQuestion);
    await page.getByLabel('End date',{exact:true}).fill('2026-03-09');
    const secondResponse=await generateAndWait();
    assert.ok(secondResponse.ok());
    const secondSaved=(await secondResponse.json()).historyEntry;
    await row(secondSaved.id).locator('.overview-answer').waitFor();
    assert.equal(await rows.first().getAttribute('data-entry-id'),secondSaved.id);
    assert.equal(await row(secondSaved.id).locator('.overview-history-toggle').getAttribute('aria-expanded'),'true');
    assert.equal(await active().locator('.overview-answer').innerText(),blockersAnswer);
    checkPrompt(prompts[2],[weekly,adHoc,next],blockersQuestion);
    assert.match(overviewRequests.at(-1).formVersion,/^[a-f0-9]{64}$/);
    assert.deepEqual(overviewRequests.at(-1),{formVersion:overviewRequests.at(-1).formVersion,start:startInstant,end:'2026-03-10T04:00:00.000Z',question:blockersQuestion});
    const period1=row(firstSaved.id).locator('.overview-history-period'), period2=row(secondSaved.id).locator('.overview-history-period');
    assert.equal(await period1.getAttribute('data-start'),startInstant);
    assert.equal(await period1.getAttribute('data-end'),endInstant);
    assert.match(await period1.innerText(),/8 Mar 2026.*8 Mar 2026/);
    assert.match(await period2.innerText(),/8 Mar 2026.*9 Mar 2026/);
    assert.equal(await row(secondSaved.id).locator('time').getAttribute('datetime'),secondSaved.createdAt);
    await page.screenshot({path:'/tmp/project-answer-history-desktop.png',fullPage:true});
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await page.screenshot({path:'/tmp/project-answer-history-mobile.png',fullPage:true});
    await page.setViewportSize({width:1280,height:900});

    // Later summaries do not rewrite previously saved coverage or answer content.
    saveSummary(pending);
    const callsBeforeBrowsing=prompts.length;
    await page.reload();
    await rows.nth(1).waitFor();
    assert.equal(await rows.first().getAttribute('data-entry-id'),secondSaved.id);
    await question.fill('Keep this draft unchanged');
    await page.getByLabel('Period',{exact:true}).selectOption({label:'Custom range'});
    await selectDay('2026-04-04');
    for (const entry of [firstSaved,secondSaved]) {
      await row(entry.id).locator('.overview-history-toggle').click();
      await row(entry.id).locator('.overview-answer').waitFor();
      assert.equal(await active().locator('.overview-answer').innerText(),entry.answer);
      assert.equal(await active().locator('.overview-coverage').innerText(),entry.included+' of '+entry.total+' meetings included');
      await active().getByText(missingReviewWarning, {exact:true}).waitFor();
      assert.equal(await question.inputValue(),'Keep this draft unchanged');
      assert.equal(await page.getByLabel('Start date',{exact:true}).inputValue(),'2026-04-04');
      assert.equal(await page.getByLabel('End date',{exact:true}).inputValue(),'2026-04-04');
      await active().getByRole('button',{name:'Copy answer',exact:true}).click();
      await active().getByText('Answer copied.',{exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),entry.answer);
    }
    assert.equal(prompts.length,callsBeforeBrowsing,'reloading and reading history make no LLM requests');
    for (const [id,name] of [[weekly,'Weekly review'],[adHoc,'Design review']]) {
      const citation=active().getByRole('link',{name,exact:true});
      assert.ok((await citation.getAttribute('href')).startsWith('#meeting/'+id+'/summary'));
      await citation.click();
      await page.getByRole('heading',{name,exact:true}).waitFor();
      await page.goBack();
      await row(secondSaved.id).locator('.overview-answer').waitFor();
    }
    assert.equal(prompts.length,callsBeforeBrowsing);
    await page.goto(b+'/overview');
    await page.getByText('No saved answers yet. Ask a question to start your history.',{exact:true}).waitFor();
    const foreignId=b.split('/').pop();
    assert.equal((await page.request.get(base+'/api/projects/'+foreignId+'/overview/history/'+firstSaved.id)).status(),404);
    assert.equal((await page.request.delete(base+'/api/projects/'+foreignId+'/overview/history/'+firstSaved.id,{data:{}})).status(),404);
    assert.equal((await savedList()).total,2);
    assert.equal(prompts.length,callsBeforeBrowsing);

    await page.goto(overviewUrl);
    await rows.nth(1).waitFor();
    await row(secondSaved.id).getByRole('button',{name:'Delete',exact:true}).click();
    await row(secondSaved.id).getByRole('button',{name:'Cancel',exact:true}).click();
    assert.equal((await savedList()).total,2);
    await row(secondSaved.id).getByRole('button',{name:'Delete',exact:true}).click();
    await page.route('**/overview/history/'+secondSaved.id,route=>route.fulfill({status:500,contentType:'application/json',body:JSON.stringify({error:'Test delete failure'})}),{times:1});
    await row(secondSaved.id).getByRole('button',{name:'Delete answer',exact:true}).click();
    await row(secondSaved.id).getByText(/Could not delete the saved answer/).waitFor();
    assert.equal((await savedList()).total,2);
    await row(secondSaved.id).getByRole('button',{name:'Delete answer',exact:true}).click();
    await row(secondSaved.id).waitFor({state:'detached'});
    await page.reload();
    await row(firstSaved.id).waitFor();
    assert.equal(await rows.count(),1);
    assert.equal((await savedList()).total,1);
    assert.equal(prompts.length,callsBeforeBrowsing);

    await page.goto('about:blank');
    await stop();
    await start(aiTransport);
    await page.goto(overviewUrl);
    await row(firstSaved.id).locator('.overview-history-toggle').click();
    await row(firstSaved.id).locator('.overview-answer').waitFor();
    assert.equal(await active().locator('.overview-answer').innerText(),statusAnswer);
    assert.equal(await active().locator('.overview-coverage').innerText(),'2 of 3 meetings included');
    await active().getByText(missingReviewWarning, {exact:true}).waitFor();
    assert.equal(prompts.length,callsBeforeBrowsing,'history survives server restart without paid requests');
    const removedMeeting=await page.request.delete(base+'/api/sessions/'+adHoc,{data:{}});
    assert.equal(removedMeeting.status(),200);
    await page.reload();
    await row(firstSaved.id).locator('.overview-history-toggle').click();
    await row(firstSaved.id).locator('.overview-answer').waitFor();
    assert.equal(await active().locator('.overview-answer').innerText(),statusAnswer);
    assert.equal(await active().getByRole('link',{name:'Design review',exact:true}).count(),1,'saved source metadata survives meeting deletion');

    await question.fill(blockersQuestion);
    await page.getByLabel('Period',{exact:true}).selectOption({label:'Custom range'});
    await selectDay('2026-03-08');
    unsupportedCitation=true;
    assert.equal((await generateAndWait()).status(),502);
    await page.locator('#overview-feedback').filter({hasText:/outside the selected/}).waitFor();
    assert.equal((await savedList()).total,1,'invalid answers are never saved');
    fail=true;
    assert.equal((await generateAndWait()).status(),502);
    assert.equal((await savedList()).total,1,'provider errors are never saved');
    const storage=join(root,'project-answer-history'), backup=storage+'-test-backup';
    renameSync(storage,backup);writeFileSync(storage,'blocked test storage');
    try {
      const unsaved=await generateAndWait();
      assert.ok(unsaved.ok());
      await page.getByText(/The answer was received but could not be saved to history/).waitFor();
      await row('unsaved').locator('.overview-answer').waitFor();
      assert.equal(await active().locator('.overview-answer').innerText(),blockersAnswer);
      await active().getByRole('button',{name:'Copy answer',exact:true}).click();
      await active().getByText('Answer copied.',{exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),blockersAnswer);
    } finally { rmSync(storage);renameSync(backup,storage); }
    assert.equal((await savedList()).total,1);

    // Seed enough snapshots to exercise the existing Previous/Next pagination convention.
    const savedStore=new ProjectAnswerHistory(root);
    for(let i=0;i<11;i++) savedStore.save(overviewProject.id,{...firstSaved,question:'Archived question '+i});
    const finalCalls=prompts.length;
    await page.reload();
    await page.getByRole('navigation',{name:'Answer history pages'}).getByText('Page 1 of 2',{exact:true}).waitFor();
    assert.equal(await rows.count(),10);
    await page.locator('#overview-history-next').click();
    await page.getByText('Page 2 of 2',{exact:true}).waitFor();
    assert.equal(await rows.count(),2);
    await row(firstSaved.id).locator('.overview-history-toggle').click();
    await row(firstSaved.id).locator('.overview-answer').waitFor();
    assert.equal(await active().locator('.overview-answer').innerText(),statusAnswer);
    assert.equal(prompts.length,finalCalls);

    await page.goto('about:blank');
    await stop();
    const catalog = join(root, 'projects.json');
    const validCatalog = readFileSync(catalog);
    writeFileSync(catalog, '{"projects":');
    await start(aiTransport);
    await page.goto(base + '/#projects');
    const restoreMessage = /restore projects\.json/i;
    await page.locator('#project-status').filter({ hasText: restoreMessage }).waitFor();
    assert.equal(await button('Create project').isVisible(), false);
    await tab('Meetings').click();
    await page.locator('#sessions article').first().waitFor();
    await page.goto(base + '/' + meetingHref(historical[0]));
    await page.locator('#meeting-project-catalog-feedback').filter({ hasText: restoreMessage }).waitFor();
    assert.equal(await assignment.isDisabled(), true);
    assert.equal(await page.locator('#meeting-error').textContent(), '');
    const savedSettings = await page.request.put(base + '/api/settings', {
      data: { botName: 'Recovery fixture', recordingMode: 'audio' },
    });
    assert.equal(savedSettings.status(), 200);
    assert.equal((await savedSettings.json()).botName, 'Recovery fixture');
    await page.goto(base + '/#schedule/' + recurring);
    await page.locator('#schedule-project-feedback').filter({ hasText: restoreMessage }).waitFor();
    assert.equal(await select.isDisabled(), true);
    await page.locator('#schedule-name').fill('Review during recovery');
    await button('Save changes').click();
    await page.getByText('Recurring meeting saved.', { exact: true }).waitFor();
    const remaining = await (await page.request.get(base + '/api/schedules')).json();
    assert.equal(remaining.schedules.find(rule => rule.id === recurring).projectId, overviewProject.id);
    assert.equal(readFileSync(catalog, 'utf8'), '{"projects":');

    await page.goto('about:blank');
    await stop();
    writeFileSync(catalog, validCatalog);
    await start(aiTransport);
    await page.goto(base + '/#projects');
    await page.locator('#projects').getByRole('link', { name: 'Release planning', exact: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log('PROJECTS_BROWSER_PASS: project tabs and lifecycle, history, Overview, saved answers, catalog failure and recovery');
  } finally {
    await browser?.close();
    await stop();
    rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
