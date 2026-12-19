const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createServer } = require('node:http');
const { mkdirSync, mkdtempSync, writeFileSync, readFileSync, renameSync, existsSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');
const { Controller } = require('../dist/src/core/meetings/controller');
const { createApp } = require('../dist/src/server/app');

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () =>
  resolve('http://127.0.0.1:' + server.address().port)));
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

async function run() {
  const root = mkdtempSync(join(tmpdir(), 'ma-integration-review-'));
  const previousEngine = process.env.SCREEN_OCR_PYTHON;
  const meetingId = 'recording-fixture';
  const freshId = 'fresh-stt-fixture';
  const whisperUploads = [], deepgramUploads = [];
  const projectId = 'project-fixture';
  const savedText = 'Last successful review summary.';
  const date = '2026-03-08T10:00:00.000Z';
  const projectFile = join(root, 'projects.json');
  const overviewInputs = [], jiraPaths = [], deliveries = [], destinations = [], webhookPaths = [];
  let server, receiver, browser, failedRegenerations = 0;
  try {
    const dir = join(root, 'recordings', meetingId);
    mkdirSync(dir, { recursive: true });
    const audio = join(dir, 'audio.webm');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', audio]);
    const audioBytes = readFileSync(audio);
    const files = [{ id: 'screenshot-000000', name: 'shot.jpg', kind: 'screenshot', status: 'ready', bytes: 4 },
      { id: 'audio-id', name: 'audio.webm', kind: 'audio', status: 'ready', bytes: audioBytes.length }];
    writeFileSync(join(dir, 'session.json'), JSON.stringify({
      id: meetingId, projectId, meetingName: 'Integration review meeting', botName: 'Fixture',
      status: 'completed', recordingMode: 'screenshots', createdAt: date, files,
    }));
    const freshDir = join(root, 'recordings', freshId);
    mkdirSync(freshDir);
    writeFileSync(join(freshDir, 'audio.webm'), audioBytes);
    writeFileSync(join(freshDir, 'session.json'), JSON.stringify({
      id: freshId, meetingName: 'Fresh STT fixture', botName: 'Fixture',
      status: 'completed', createdAt: date, files: [files[1]],
    }));
    writeFileSync(join(dir, 'shot.jpg'), Buffer.from([255, 216, 255, 217]));
    writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', options: { provider: 'deepgram', audioFileId: 'audio-id', language: 'en', diarize: true }, transcript: {
      audioFileId: 'audio-id', audioFile: 'audio.webm', language: 'en', diarize: false,
      model: 'nova-3', createdAt: date, text: 'Synthetic transcript.', segments: [],
    } }));
    writeFileSync(join(dir, 'summary.json'), JSON.stringify({ status: 'completed', result: {
      text: savedText, provider: 'openai', model: 'gpt-4.1', prompt: 'Fixture', createdAt: date, transcriptHash: 'fixture',
    } }));
    writeFileSync(projectFile, JSON.stringify({
      projects: [{ id: projectId, name: 'Integration review project' }], deletedScheduleProjects: {},
    }));
    const engine = join(root, 'engine');
    writeFileSync(engine, `#!/usr/bin/env node
if (process.argv.at(-1) !== '--check') console.log(JSON.stringify({
  issueKeys: ['ABC-123'], firstCaptureMs: 1000, timingNote: 'Fixture',
  intervals: [{ issueKey: 'ABC-123', startMs: 1000, endMs: 6000, endEstimated: false }]
}));
`, { mode: 0o700 });
    process.env.SCREEN_OCR_PYTHON = engine;
    receiver = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.url === '/inference') {
        whisperUploads.push(body);
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ text: 'Recovered local transcript.', segments: [] }));
      }
      webhookPaths.push(req.url);
      deliveries.push(JSON.parse(body));
      res.writeHead(204).end();
    });
    const receiverUrl = await listen(receiver);
    const start = () => createApp(new Controller(root, () => { throw Error('No live meetings'); }), {
      publicDir: join(__dirname, '../public'),
      deepgramFetch: async (...args) => {
        deepgramUploads.push(args);
        assert.fail('Unexpected Deepgram transcription');
      },
      aiFetch: async (_url, init) => {
        const input = JSON.parse(init.body);
        if (!input.response_format) {
          destinations.push(String(_url));
          failedRegenerations++;
          return new Response(null, { status: 503 });
        }
        overviewInputs.push(JSON.parse(input.messages[1].content));
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
          answer: 'Answer from the retained summary.', meetingIds: [meetingId],
        }) } }] });
      },
      jiraFetch: async url => {
        jiraPaths.push(new URL(url).pathname);
        return Response.json({ key: 'ABC-123', fields: { summary: 'Synthetic Jira issue', status: { name: 'Open' } } });
      },
    });
    server = start();
    const base = await listen(server);
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
    const page = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(10000);
    const request = (path, method, data) => page.request.fetch(base + '/api' + path, { method, data });
    const configure = async (path, data) => assert.equal((await request(path, 'PUT', data)).status(), 200);
    for (const id of ['screen-ocr', 'jira', 'outgoing-webhooks'])
      await configure('/plugins/' + id + '/enabled', { enabled: true });
    await configure('/plugins/jira/connection', { baseUrl: 'https://team.atlassian.net', email: 'fixture@example.com', apiToken: 'fixture-token' });
    await configure('/plugins/outgoing-webhooks/connection', {
      url: receiverUrl + '/webhook/fixture', token: 'fixture-token',
      mapping: [{ field: 'meeting_key', key: 'meeting_key' }, { field: 'summary', key: 'summary' }],
    });
    await configure('/settings/ai', { provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-token' });

    const projectHash = '#project/' + projectId;
    await page.goto(base + '/' + projectHash);
    await page.locator('#project-history').getByRole('link', { name: 'Integration review meeting' }).click();
    await page.getByRole('tab', { name: 'OCR', exact: true }).click();
    assert.match(new URL(page.url()).hash, /plugin-screen-ocr-ocr\?from=project\/project-fixture$/);
    await page.getByRole('button', { name: 'Run analysis' }).click();
    await page.getByText('Analysis complete.', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'Jira', exact: true }).click();
    assert.deepEqual(jiraPaths, []);
    await page.getByRole('button', { name: 'Fetch issues' }).click();
    await page.getByText('Synthetic Jira issue', { exact: true }).waitFor();
    assert.deepEqual(jiraPaths, ['/rest/api/3/issue/ABC-123']);
    await page.getByRole('link', { name: 'Back to project' }).click();
    await page.waitForURL(base + '/' + projectHash);
    await page.locator('#project-history').getByRole('link', { name: 'Integration review meeting' }).waitFor();

    const summaryPath = '/sessions/' + meetingId + '/summary';
    const editor = await page.context().newPage();
    await editor.goto(base + '/#settings/ai');
    const local = await (await request('/settings/ai/compatible-models','POST',{
      name:'Office', model:'local-model', baseUrl:'http://office.invalid/v1',
    })).json();
    await configure('/settings/ai/provider',{provider:local.id});
    await page.goto(base + '/#meeting/' + meetingId + '/summary');
    await page.locator('#summary-provider').filter({hasText:'http://office.invalid/v1/chat/completions'}).waitFor();
    const generate = page.locator('#summary-submit');
    const posted = suffix => page.waitForResponse(r => r.request().method()==='POST' && r.url().endsWith(suffix));
    const switchProvider = page.waitForEvent('dialog').then(async dialog => {
      assert.match(dialog.message(), /Office · local-model/);
      const changed = await editor.request.put(base+'/api/settings/ai/provider',{data:{provider:'openai'}});
      assert.equal(changed.status(),200);
      await dialog.accept();
    });
    const [stale] = await Promise.all([posted(summaryPath),generate.click(),switchProvider]);
    assert.equal(stale.status(),409);
    assert.deepEqual(destinations,[]);
    await page.locator('#summary-provider').filter({hasText:'api.openai.com'}).waitFor();
    page.once('dialog',dialog=>dialog.accept());
    const [accepted] = await Promise.all([posted(summaryPath),generate.click()]);
    assert.equal(accepted.status(),202);
    await page.waitForFunction(async path => (await (await fetch('/api' + path)).json()).status === 'failed', summaryPath);
    assert.equal(failedRegenerations, 1);
    assert.equal((await (await request(summaryPath, 'GET')).json()).result.text, savedText);
    assert.deepEqual(destinations,['https://api.openai.com/v1/chat/completions']);
    const overviewPath = '/projects/' + projectId + '/overview';
    const overview = await request(overviewPath, 'POST', {
      formVersion: (await (await request(overviewPath+'?start=2026-03-08T00:00:00Z&end=2026-03-09T00:00:00Z','GET')).json()).formVersion,
      start: '2026-03-08T00:00:00Z', end: '2026-03-09T00:00:00Z', question: 'What did we discuss?',
    });
    assert.equal(overview.status(), 200);
    assert.deepEqual(overviewInputs[0].meetings, [{ id: meetingId, summary: savedText }]);
    assert.deepEqual((await overview.json()).historyEntry.meetingIds, [meetingId]);
    await page.getByRole('tab',{name:'Webhook',exact:true}).click();
    const send = page.getByRole('button',{name:'Send to n8n'});
    await page.getByText('Destination: '+receiverUrl,{exact:false}).waitFor();
    const changed = await editor.request.put(base+'/api/plugins/outgoing-webhooks/connection',{data:{
      url: receiverUrl+'/new-workflow?secret=hidden-value',token:'new-fixture-token',
      mapping:[{field:'meeting_key',key:'meeting_key'},{field:'summary',key:'summary'}],
    }});
    assert.equal(changed.status(),200);
    assert.doesNotMatch(await changed.text(),/hidden-value|new-workflow|new-fixture-token/);
    const sendPath = '/send?meetingId='+meetingId;
    const [staleSend] = await Promise.all([posted(sendPath),send.click()]);
    assert.equal(staleSend.status(),409);
    assert.deepEqual(deliveries,[]);
    await page.getByText(/Refresh the webhook tab/).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(),/hidden-value|new-workflow|new-fixture-token/);
    const [freshSend] = await Promise.all([posted(sendPath),send.click()]);
    assert.equal(freshSend.status(),200);
    assert.deepEqual(webhookPaths,['/new-workflow?secret=hidden-value']);
    await editor.close();
    await page.goto(base + '/' + projectHash);
    assert.deepEqual(deliveries, [{ meeting_key: 'integration-review-meeting:2026-03-08', summary: savedText }]);

    // D13: only move the synthetic key, leaving the encrypted store intact.
    const key = join(root, 'secrets/master.key'), credentials = join(root, 'settings/api-keys.json');
    await configure('/settings/deepgram', {apiKey:'synthetic-key'});
    const before = readFileSync(credentials);
    renameSync(key, key + '.backup');
    for (const path of ['/providers', '/settings/ai'])
      assert.equal((await request(path, 'GET')).status(), 409);
    for (const path of ['', '/transcription', '/summary', '/summary/download', '/files/audio-id'])
      assert.equal((await request('/sessions/' + meetingId + path, 'GET')).status(), 200);
    await page.goto(base + '/#meeting/' + meetingId + '/transcription');
    await page.reload();
    await page.locator('#transcript-result').getByText('Synthetic transcript.').waitFor({timeout:3000});
    await page.locator('#transcription-status').filter({hasText:'master.key'}).waitFor();
    assert.equal((await request('/sessions/' + meetingId + '/transcription', 'POST', {})).status(), 409);
    assert.equal(await page.locator('#transcription-submit').isDisabled(), true);
    await page.locator('#meeting-tab-summary').click();
    await page.locator('#summary-result').getByText(savedText).waitFor();
    await page.locator('#summary-status').filter({hasText:'master.key'}).waitFor();
    assert.equal(await page.locator('#summary-submit').isDisabled(), true);
    assert.equal((await request(summaryPath, 'POST', { regenerate:true })).status(), 409);
    assert.equal(failedRegenerations, 1);
    assert.equal(existsSync(key), false);
    assert.deepEqual(readFileSync(credentials), before);
    const responses = [];
    const keyRestoredAt = performance.now();
    const recordRecoveryResponse = response => {
      const path = new URL(response.url()).pathname;
      const label = path === '/api/providers' ? 'provider catalog'
        : path === '/api/sessions/' + meetingId + '/summary' ? 'summary'
        : path === '/api/sessions/' + meetingId + '/transcription' ? 'transcription'
        : undefined;
      if (!label || response.request().method() !== 'GET') return;
      if (responses.length === 16) responses.shift();
      responses.push(`${Math.round(performance.now() - keyRestoredAt)}ms ${label} HTTP ${response.status()}`);
    };
    page.on('response', recordRecoveryResponse);
    try {
      renameSync(key + '.backup', key);
      await page.waitForFunction(() => !document.querySelector('#summary-submit').disabled &&
        !document.querySelector('#transcription-submit').disabled);
    } finally {
      page.off('response', recordRecoveryResponse);
      console.log('[Integration key recovery]', responses.join(', '));
    }
    const configMarkers = ['f05-ui-synthetic-password', 'f05-ui-synthetic-token', 'https://config.invalid/f05-ui-destination'];
    const damaged = Buffer.from(`{"password":"${configMarkers[0]}",\n"token":"${configMarkers[1]}","url":"${configMarkers[2]}",`);
    writeFileSync(credentials, damaged);
    await page.reload();
    await page.locator('#summary-status').filter({hasText:'Cannot decrypt credentials'}).waitFor();
    const visibleText = await page.locator('body').innerText();
    for (const marker of configMarkers) assert.equal(visibleText.includes(marker), false);
    assert.doesNotMatch(visibleText, /SyntaxError/);
    assert.match(await page.locator('#summary-result').innerText(), /Last successful review/);
    assert.equal(await page.locator('#summary-submit').isDisabled(), true);
    assert.deepEqual(readFileSync(credentials), damaged);
    writeFileSync(credentials, before);
    assert.equal(failedRegenerations, 1);

    await configure('/settings/whisper', { address: receiverUrl });
    const provider = page.locator('#transcription-provider');
    const language = page.locator('#transcription-language');
    const speakers = page.locator('#transcription-diarize');
    const submit = page.locator('#transcription-submit');
    const status = page.locator('#transcription-status');
    for (const [index, fixture] of [meetingId, freshId].entries()) {
      await page.goto(base + '/#meeting/' + fixture + '/transcription');
      await provider.locator('option[value="whisper"]').waitFor({ state: 'attached' });
      await page.waitForFunction(() => document.querySelector('#transcription-provider').value === 'deepgram');
      if (fixture === meetingId) {
        assert.equal(await language.inputValue(), 'en');
        assert.equal(await speakers.isChecked(), true);
        await language.selectOption('de');
        renameSync(key, key + '.backup');
        await page.evaluate(() => MeetingView.refresh());
        await status.filter({ hasText: 'master.key' }).waitFor();
        assert.equal(await submit.isDisabled(), true);
        assert.equal(await language.inputValue(), 'de');
        assert.equal(await speakers.isChecked(), true);
        renameSync(key + '.backup', key);
        await page.waitForFunction(() => !document.querySelector('#transcription-submit').disabled);
        assert.equal(await language.inputValue(), 'de');
        assert.equal(await speakers.isChecked(), true);
      }
      await provider.selectOption('whisper');
      await language.selectOption('ru');
      renameSync(key, key + '.backup');
      await page.evaluate(() => MeetingView.refresh());
      await status.filter({ hasText: 'master.key' }).waitFor();
      assert.equal(await submit.isDisabled(), true);
      assert.equal(await language.inputValue(), 'ru');
      assert.equal(await speakers.isChecked(), false);
      renameSync(key + '.backup', key);
      await page.evaluate(() => MeetingView.refresh());
      await page.waitForFunction(() => !document.querySelector('#transcription-submit').disabled);
      assert.equal(await provider.inputValue(), 'whisper');
      assert.equal(whisperUploads.length, index);
      assert.deepEqual(deepgramUploads, []);

      if (fixture === freshId) {
        await page.route('**/api/providers', async route => {
          const response = await route.fetch();
          const catalog = await response.json();
          catalog.stt = catalog.stt.filter(item => item.id !== 'whisper');
          await route.fulfill({ response, json: catalog });
        });
        await page.evaluate(() => MeetingView.refresh());
        await status.filter({ hasText: 'Choose a provider' }).waitFor();
        assert.equal(await submit.isDisabled(), true);
        await page.unroute('**/api/providers');
        await page.evaluate(() => MeetingView.refresh());
        assert.equal(await submit.isDisabled(), true);
        assert.equal(whisperUploads.length, index);
        assert.deepEqual(deepgramUploads, []);
        await provider.selectOption('whisper');
      }
      const path = '/api/sessions/' + fixture + '/transcription';
      const [submitted] = await Promise.all([
        page.waitForResponse(response => response.url() === base + path && response.request().method() === 'POST'),
        submit.click(),
      ]);
      assert.equal(submitted.status(), 202);
      assert.match(submitted.request().postDataJSON().formVersion,/^[a-f0-9]{64}$/);
      assert.deepEqual(submitted.request().postDataJSON(), {
        formVersion: submitted.request().postDataJSON().formVersion,
        provider: 'whisper', audioFileId: 'audio-id', language: 'ru', diarize: false,
      });
      await page.locator('#transcript-result').getByText('Recovered local transcript.', { exact: true }).waitFor();
      assert.equal(whisperUploads.length, index + 1);
      assert.deepEqual(deepgramUploads, []);
    }
    await page.goto('about:blank');
    await close(server);
    writeFileSync(projectFile, '{"projects":');
    server = start();
    const degraded = await listen(server);
    assert.equal((await page.request.get(degraded + '/health')).status(), 200);
    assert.equal((await page.request.get(degraded + '/api/projects')).status(), 409);
    for (const path of ['/api/sessions', '/api/sessions/' + meetingId, '/api/settings'])
      assert.equal((await page.request.get(degraded + path)).status(), 200);
    assert.equal(readFileSync(projectFile, 'utf8'), '{"projects":');
    console.log('Integration review passed: Projects through OCR and Jira, retained summary in Overview and webhook, damaged catalog isolation.');
  } finally {
    await browser?.close();
    if (server?.listening) await close(server);
    if (receiver?.listening) await close(receiver);
    if (previousEngine === undefined) delete process.env.SCREEN_OCR_PYTHON;
    else process.env.SCREEN_OCR_PYTHON = previousEngine;
    rmSync(root, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
