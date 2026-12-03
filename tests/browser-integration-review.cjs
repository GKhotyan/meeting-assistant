const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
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
  const projectId = 'project-fixture';
  const savedText = 'Last successful review summary.';
  const date = '2026-03-08T10:00:00.000Z';
  const projectFile = join(root, 'projects.json');
  const overviewInputs = [], jiraPaths = [], deliveries = [];
  let server, receiver, browser, failedRegenerations = 0;
  try {
    const dir = join(root, 'recordings', meetingId);
    mkdirSync(dir, { recursive: true });
    const files = [{ id: 'screenshot-000000', name: 'shot.jpg', kind: 'screenshot', status: 'ready', bytes: 4 }];
    writeFileSync(join(dir, 'session.json'), JSON.stringify({
      id: meetingId, projectId, meetingName: 'Integration review meeting', botName: 'Fixture',
      status: 'completed', recordingMode: 'screenshots', createdAt: date, files,
    }));
    writeFileSync(join(dir, 'shot.jpg'), Buffer.from([255, 216, 255, 217]));
    writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', transcript: {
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
      deliveries.push(JSON.parse(body));
      res.writeHead(204).end();
    });
    const receiverUrl = await listen(receiver);
    const start = () => createApp(new Controller(root, () => { throw Error('No live meetings'); }), {
      publicDir: join(__dirname, '../public'),
      aiFetch: async (_url, init) => {
        const input = JSON.parse(init.body);
        if (!input.response_format) {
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
    const page = await browser.newPage();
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
    assert.equal((await request(summaryPath, 'POST', { regenerate: true })).status(), 202);
    await page.waitForFunction(async path => (await (await fetch('/api' + path)).json()).status === 'failed', summaryPath);
    assert.equal(failedRegenerations, 1);
    assert.equal((await (await request(summaryPath, 'GET')).json()).result.text, savedText);
    const overview = await request('/projects/' + projectId + '/overview', 'POST', {
      start: '2026-03-08T00:00:00Z', end: '2026-03-09T00:00:00Z', question: 'What did we discuss?',
    });
    assert.equal(overview.status(), 200);
    assert.deepEqual(overviewInputs[0].meetings, [{ id: meetingId, summary: savedText }]);
    assert.deepEqual((await overview.json()).historyEntry.meetingIds, [meetingId]);
    const webhook = await request('/plugins/outgoing-webhooks/send?meetingId=' + meetingId, 'POST', {});
    assert.equal((await webhook.json()).sent, true);
    assert.deepEqual(deliveries, [{ meeting_key: 'integration-review-meeting:2026-03-08', summary: savedText }]);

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
