const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { Controller } = require('../dist/src/core/meetings/controller');
const { createApp } = require('../dist/src/server/app');

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () =>
  resolve('http://127.0.0.1:' + server.address().port)));
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

async function run() {
  const root = mkdtempSync(join(tmpdir(), 'ma-browser-webhooks-'));
  const calls = [];
  const token = 'webhook-fixture-token';
  const meetingName = '  ЕЖЕНЕДЕЛЬНЫЙ\tСинк  ';
  const date = '2026-11-30T21:00:00Z';
  const text = '\nТекст резюме встречи\n';
  const defaultMapping = [{ field: 'meeting_key', key: 'meeting_key' }, { field: 'summary', key: 'summary' }, { field: 'model', key: 'model' }];
  const defaultBody = { meeting_key: 'еженедельный-синк:2026-12-01', summary: text, model: 'glm-5.4' };
  const expectedMarkdown = readFileSync(join(__dirname, 'fixtures/outgoing-webhook-summary.md'), 'utf8');
  let app, receiver, browser, context, release, notify;
  try {
    const savedResult = {
      text, createdAt: date, provider: 'zai', model: 'glm-5.4', prompt: '', transcriptHash: 'fixture',
    };
    const saveSummary = (id, result) => writeFileSync(join(root, 'recordings', id, 'summary.json'),
      JSON.stringify({ status: 'completed', result }));
    for (const id of ['with-summary', 'same-meeting-key', 'without-summary', 'structured']) {
      const dir = join(root, 'recordings', id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'session.json'), JSON.stringify({
        id, meetingName, recordingMode: 'audio', botName: 'Fixture', status: 'completed', createdAt: date, files: [],
        ...(id === 'without-summary' && { scheduleId: 'fixture-schedule' }),
      }));
      if (id === 'without-summary')
        writeFileSync(join(dir, 'automation.json'), JSON.stringify({ status: 'failed', completed: [], plannedSteps: ['core:summary'] }));
      if (id === 'with-summary' || id === 'same-meeting-key') saveSummary(id, savedResult);
      if (id === 'structured')
        writeFileSync(join(dir, 'summary.json'), readFileSync(join(__dirname, 'fixtures/outgoing-webhook-summary.json')));
    }
    let hold, mode = 204;
    receiver = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push({ path: req.url, method: req.method, contentType: req.headers['content-type'],
        apiKey: req.headers['x-api-key'], body: JSON.parse(body) });
      notify?.();
      await hold;
      if (mode === 0) return res.destroy();
      if (mode === 302) res.setHeader('Location', '/unintended');
      res.writeHead(mode).end('private upstream response');
    });
    const target = await listen(receiver) + '/webhook/fixture';
    const startApp = () => createApp(new Controller(root, () => { throw Error('No Zoom joins allowed'); }), {
      publicDir: join(__dirname, '../public'), password: 'app-fixture',
    });
    app = startApp();
    let origin = await listen(app);
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
    context = await browser.newContext({ httpCredentials: { username: 'assistant', password: 'app-fixture' } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const request = (method, path, data, headers) =>
      page.request.fetch(origin + '/api/plugins/outgoing-webhooks/' + path, { method, data, headers });
    const send = async id => request('POST', 'send?meetingId=' + id, {
      formVersion: (await (await request('GET','status?meetingId='+id)).json()).formVersion,
    });
    const deliveryStatus = async () => {
      const status = await request('GET', 'status?meetingId=with-summary');
      assert.equal(status.status(), 200);
      return status.json();
    };
    const sendAgain = async confirmation => request('POST', 'send-again?meetingId=with-summary', {
      confirmRetry: true, confirmation, formVersion: (await deliveryStatus()).formVersion,
    });
    const open = id => page.goto(origin + '/#meeting/' + id + '/summary');
    const card = page.locator('#plugin-settings-outgoing-webhooks');
    const webhookTab = page.getByRole('tab', { name: 'Webhook', exact: true });
    const sendButton = page.getByRole('button', { name: 'Send to n8n' });
    const retryButton = page.getByRole('button', { name: 'Send again', exact: true });
    const urlField = card.getByLabel('Webhook URL');
    const tokenField = card.getByLabel('X-API-Key token');
    const toggle = name => card.getByRole('button', { name: name + ' Outgoing Webhooks' });
    const settings = () => page.getByRole('tab', { name: 'Settings', exact: true }).click();

    assert.equal((await send('with-summary')).status(), 409);
    assert.equal((await request('GET', 'connection')).status(), 409);
    await open('with-summary');
    await page.getByRole('heading', { name: /ЕЖЕНЕДЕЛЬНЫЙ/ }).waitFor();
    assert.equal(await webhookTab.count(), 0);
    await settings();
    await toggle('Enable').waitFor();
    assert.equal(await urlField.count(), 0);
    await toggle('Enable').click();
    await urlField.waitFor();
    assert.match(await card.locator('pre').textContent(), /"meeting_key": "еженедельный-синк:2026-12-01"/);
    assert.match(await card.locator('pre').textContent(), /"summary": "Текст резюме встречи"/);
    assert.match(await card.locator('pre').textContent(), /"model": "glm-5\.4"/);
    assert.deepEqual(calls, []);

    const invalid = await request('PUT', 'connection', { url: 'file:///tmp/fixture', token, mapping: defaultMapping });
    assert.equal((await invalid.json()).valid, false);
    await urlField.fill(target);
    await tokenField.fill(token);
    const saveButton = card.getByRole('button', { name: 'Save webhook' });
    await saveButton.click();
    await card.getByText('Webhook settings saved.').waitFor();
    assert.equal(await tokenField.inputValue(), '');
    assert.doesNotMatch(await (await request('GET', 'connection')).text(), /webhook-fixture-token/);
    assert.doesNotMatch(readFileSync(join(root, 'settings/api-keys.json'), 'utf8'), /webhook-fixture-token/);
    await open('without-summary');
    assert.equal((await send('without-summary')).status(), 409);
    await webhookTab.waitFor();
    assert.ok(await webhookTab.isDisabled());
    const summaryTab = page.getByRole('tab', { name: 'Summary', exact: true });
    const recordingTab = page.getByRole('tab', { name: 'Recording', exact: true });
    const fontWeight = tab => tab.evaluate(button => getComputedStyle(button).fontWeight);
    assert.equal(await fontWeight(summaryTab), '750');
    assert.equal(await fontWeight(webhookTab), '400');
    assert.equal(await fontWeight(recordingTab), '400');
    await recordingTab.click();
    await page.waitForURL('**/#meeting/without-summary/recording');
    await recordingTab.press('End');
    await page.waitForURL('**/#meeting/without-summary/summary');
    await page.waitForFunction(() => document.activeElement?.id === 'meeting-tab-summary' &&
      document.activeElement.getAttribute('aria-selected') === 'true');
    await page.goto(origin + '/#meeting/without-summary/plugin-outgoing-webhooks-delivery');
    await page.waitForURL('**/#meeting/without-summary/recording');
    assert.equal(await sendButton.count(), 0, 'A direct link cannot open a disabled Webhook tab');
    saveSummary('without-summary', savedResult);
    await page.waitForFunction(() => document.getElementById('meeting-tab-plugin-outgoing-webhooks-delivery')?.disabled === false);
    await webhookTab.click();
    await sendButton.waitFor();
    assert.equal((await request('POST', 'send?meetingId=with-summary', { summary: 'Injected' })).status(), 409);
    assert.equal((await request('POST', 'send?meetingId=with-summary', {}, { Origin: 'https://other.invalid' })).status(), 403);
    const expectedRequest = { path: '/webhook/fixture', method: 'POST',
      contentType: 'application/json', apiKey: token, body: defaultBody };
    assert.deepEqual(calls, []);

    assert.equal((await (await send('with-summary')).json()).sent, true);
    assert.deepEqual(calls, [expectedRequest]);
    assert.equal((await (await send('structured')).json()).sent, true);
    assert.deepEqual(calls[1], { ...expectedRequest, body: { ...defaultBody, summary: expectedMarkdown, model: 'fixture' } });
    await open('with-summary');
    await webhookTab.click();
    await sendButton.waitFor();
    assert.equal(calls.length, 2);

    hold = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { notify = resolve; });
    await sendButton.click();
    await started;
    assert.equal(await sendButton.isDisabled(), true);
    await page.getByRole('tab', { name: 'Summary', exact: true }).click();
    await webhookTab.click();
    await sendButton.waitFor();
    assert.equal(await sendButton.isDisabled(), true);
    release();
    await page.getByText('Summary sent to n8n.').waitFor();
    assert.deepEqual(calls[2], expectedRequest);

    await settings();
    await urlField.waitFor();
    await card.getByLabel('JSON key 2').fill('meeting_key');
    assert.equal(await saveButton.isDisabled(), true);
    await card.getByLabel('JSON key 2').fill('notes');
    await card.getByLabel('Remove field 1').click();
    await card.getByLabel('JSON key 2').fill('summary_model');
    await card.getByRole('button', { name: 'Add field' }).click();
    await card.getByLabel('Meeting Assistant field 3').selectOption('meeting_name');
    await card.getByLabel('JSON key 3').fill('title');
    await card.getByRole('button', { name: 'Add field' }).click();
    await card.getByLabel('Meeting Assistant field 4').selectOption('created_at');
    await card.getByLabel('JSON key 4').fill('timestamp');
    assert.deepEqual(JSON.parse(await card.locator('pre').textContent()), {
      notes: 'Текст резюме встречи', summary_model: 'glm-5.4', title: 'Еженедельный синк', timestamp: date,
    });
    await saveButton.click();
    await card.getByText('Webhook settings saved.').waitFor();
    assert.equal(calls.length, 3);

    await open('with-summary');
    await webhookTab.click();
    mode = 503;
    await sendButton.click();
    await page.getByText('Webhook returned HTTP 503.').waitFor();
    assert.deepEqual(calls[3], { ...expectedRequest, body: { notes: text, summary_model: 'glm-5.4', title: meetingName, timestamp: date } });
    await retryButton.waitFor();
    assert.equal(await sendButton.isVisible(), false);
    await page.getByText(/may have started the n8n workflow/).waitFor();
    assert.equal((await send('with-summary')).status(), 409);
    assert.equal(calls.length, 4);
    assert.equal(await page.getByText('private upstream response').count(), 0);
    mode = 204;
    assert.equal((await (await sendAgain((await deliveryStatus()).confirmation)).json()).sent, true);
    mode = 302;
    const redirect = await (await send('with-summary')).json();
    assert.equal(redirect.sent, false);
    assert.equal(redirect.status, 'unconfirmed');
    assert.equal(calls.length, 6);
    assert.equal(calls[5].path, '/webhook/fixture');
    mode = 204;
    assert.equal((await (await sendAgain((await deliveryStatus()).confirmation)).json()).sent, true);

    await request('PUT', 'connection', { url: target, token, mapping: defaultMapping });
    mode = 204;
    const beforeParallel = calls.length;
    hold = new Promise(resolve => { release = resolve; });
    const firstStarted = new Promise(resolve => { notify = resolve; });
    const firstSend = send('with-summary');
    await firstStarted;
    hold = undefined; // Only the first receiver request stays blocked.
    const duplicate = await send('with-summary');
    assert.equal(duplicate.status(), 409);
    assert.match((await duplicate.json()).error, /already being sent/i);
    assert.deepEqual(calls.slice(beforeParallel), [expectedRequest]);

    assert.equal((await (await send('same-meeting-key')).json()).sent, true);
    saveSummary('with-summary', { ...savedResult, createdAt: '2026-12-01T10:00:00Z' });
    assert.equal((await (await send('with-summary')).json()).sent, true);
    assert.deepEqual(calls.slice(beforeParallel), [expectedRequest, expectedRequest, expectedRequest]);
    release();
    assert.equal((await (await firstSend).json()).sent, true);
    saveSummary('with-summary', savedResult);

    // The confirmed retries above ran through the API. Read the resulting ready state.
    await page.reload();
    await sendButton.waitFor();
    const beforeTimeout = calls.length;
    hold = new Promise(resolve => { release = resolve; });
    const timeoutStarted = new Promise(resolve => { notify = resolve; });
    const timedOutResponse = page.waitForResponse(response => response.request().method() === 'POST' &&
      response.url().endsWith('/send?meetingId=with-summary'), { timeout: 20000 });
    await sendButton.click();
    await timeoutStarted;
    assert.deepEqual(calls.slice(beforeTimeout), [expectedRequest]);
    const timedOut = await (await timedOutResponse).json();
    assert.equal(timedOut.sent, false);
    assert.equal(timedOut.status, 'unconfirmed');
    const warning = page.getByText('Could not confirm delivery. The previous request may have started the n8n workflow.', { exact: true });
    await warning.waitFor();
    await retryButton.waitFor();
    assert.equal(await sendButton.isVisible(), false);
    assert.equal((await send('with-summary')).status(), 409);
    assert.deepEqual(calls.slice(beforeTimeout), [expectedRequest]);
    release();
    hold = undefined;

    await page.reload();
    await retryButton.waitFor();
    await warning.waitFor();
    assert.equal((await send('with-summary')).status(), 409);

    await page.goto('about:blank');
    await close(app);
    app = startApp();
    origin = await listen(app);
    await open('with-summary');
    await webhookTab.click();
    await retryButton.waitFor();
    await warning.waitFor();
    assert.equal((await send('with-summary')).status(), 409);
    const confirmation = (await deliveryStatus()).confirmation;
    const cancelDialog = page.waitForEvent('dialog').then(async dialog => {
      assert.match(dialog.message(), /may publish this summary twice/i);
      await dialog.dismiss();
    });
    await Promise.all([cancelDialog, retryButton.click()]);
    assert.deepEqual(calls.slice(beforeTimeout), [expectedRequest]);

    hold = new Promise(resolve => { release = resolve; });
    const retryVersion = (await deliveryStatus()).formVersion;
    const retryStarted = new Promise(resolve => { notify = resolve; });
    const acceptDialog = page.waitForEvent('dialog').then(dialog => dialog.accept());
    await Promise.all([acceptDialog, retryButton.click(), retryStarted]);
    const parallelRetry = await request('POST', 'send-again?meetingId=with-summary', {
      confirmation, confirmRetry: true, formVersion: retryVersion,
    });
    assert.equal(parallelRetry.status(), 409);
    assert.match((await parallelRetry.json()).error, /already being sent/i);
    assert.deepEqual(calls.slice(beforeTimeout), [expectedRequest, expectedRequest]);
    release();
    hold = undefined;
    await page.getByText('Summary sent to n8n.', { exact: true }).waitFor();
    await sendButton.waitFor();
    assert.equal((await sendAgain(confirmation)).status(), 409);

    mode = 0;
    const dropped = await (await send('with-summary')).json();
    assert.equal(dropped.status, 'unconfirmed');
    assert.equal((await send('with-summary')).status(), 409);
    mode = 204;
    assert.equal((await (await sendAgain((await deliveryStatus()).confirmation)).json()).sent, true);
    assert.deepEqual(calls.slice(beforeTimeout), Array(4).fill(expectedRequest));

    const beforeCancellation = calls.length;
    hold = new Promise(resolve => { release = resolve; });
    const cancellationStarted = new Promise(resolve => { notify = resolve; });
    const cancelled = send('with-summary');
    await cancellationStarted;
    assert.equal((await request('PUT', 'enabled', { enabled: false })).status(), 200);
    assert.equal((await cancelled).status(), 409);
    assert.deepEqual(calls.slice(beforeCancellation), [expectedRequest]);
    release();
    hold = undefined;
    assert.equal((await request('PUT', 'enabled', { enabled: true })).status(), 200);
    assert.equal((await send('with-summary')).status(), 409);
    assert.equal((await (await sendAgain((await deliveryStatus()).confirmation)).json()).sent, true);
    assert.deepEqual(calls.slice(beforeCancellation), [expectedRequest, expectedRequest]);

    const beforeLostResponse = calls.length;
    await open('with-summary');
    await webhookTab.click();
    await page.route(url => url.pathname.endsWith('/send') && url.searchParams.get('meetingId') === 'with-summary',
      async route => { await route.fetch(); await route.abort(); }, { times: 1 });
    await sendButton.click();
    await page.getByText("Could not read the app's response.", { exact: true }).waitFor();
    assert.equal(await sendButton.isDisabled(), false);
    assert.equal(await retryButton.isVisible(), false);
    assert.deepEqual(calls.slice(beforeLostResponse), [expectedRequest]);

    const legacy = JSON.parse(readFileSync(join(__dirname, 'fixtures/outgoing-webhook-summary.json'), 'utf8'));
    delete legacy.model;
    writeFileSync(join(root, 'recordings', 'structured', 'summary.json'), JSON.stringify(legacy));
    assert.equal((await (await send('structured')).json()).sent, true);
    const markdownWithoutModel = expectedMarkdown.replace(/^##### Summary \(generated by fixture\)/, '##### Summary');
    assert.deepEqual(calls.at(-1), { ...expectedRequest, body: { ...defaultBody, summary: markdownWithoutModel, model: null } });

    const beforeDisable = calls.length;
    await settings();
    await toggle('Disable').click();
    await toggle('Enable').waitFor();
    assert.equal(await urlField.count(), 0);
    assert.equal((await send('with-summary')).status(), 409);
    await open('with-summary');
    await page.getByRole('heading', { name: /ЕЖЕНЕДЕЛЬНЫЙ/ }).waitFor();
    assert.equal(await webhookTab.count(), 0);
    assert.equal(calls.length, beforeDisable);
    assert.deepEqual(errors, []);
    console.log('Outgoing Webhooks browser smoke passed: payloads, persistent unconfirmed delivery, confirmed retry, concurrency and cancellation.');
  } finally {
    const trace = message => console.log('[Webhook teardown]', Math.round(performance.now()), message);
    release?.();
    trace('closing browser context');
    await context?.close();
    trace('closing browser');
    await browser?.close();
    trace('closing app server');
    if (app?.listening) await close(app);
    trace('closing receiver');
    if (receiver?.listening) await close(receiver);
    rmSync(root, { recursive: true, force: true });
    trace('resources closed');
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
