const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { mkdtempSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createServer } = require('node:net');
const { createServer: createHttpServer } = require('node:http');
(async () => {
  for (const file of ['dist/src/worker/main.js', 'dist/capture.js', 'public/plugins/transcript-statistics.js', 'public/plugins/screen-ocr.js', 'public/plugins/ai-screen-analysis.js', 'public/plugins/jira.js', 'public/plugins/jira-analytics.js', 'dist/src/server/jira-analytics-worker.js', 'public/plugins/outgoing-webhooks.js']) assert.ok(existsSync(file), 'Missing ' + file);
  const reservation = createServer(); await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const root = mkdtempSync(join(tmpdir(), 'ma-main-smoke-'));
  for (const [mode, bind, password, expected] of [
    ['sever', '127.0.0.1', '', 'ACCESS_MODE'],
    ['local', '192.168.1.10', '', 'BIND_ADDRESS'],
    ['server', '127.0.0.1', '   ', 'APP_PASSWORD'],
  ]) {
    const data = join(root, 'invalid');
    const result = spawnSync(process.execPath, ['dist/src/server/main.js'], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: '0', DATA_DIR: data, PUBLIC_ORIGIN: '',
        ACCESS_MODE: mode, BIND_ADDRESS: bind, APP_PASSWORD: password },
      encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 1, expected + ' should prevent startup: ' + result.stdout);
    assert.ok(result.stderr.includes(expected), result.stderr);
    assert.equal(existsSync(data), false);
  }
  const rule = { days: 1, types: ['screen'], protectAudio: false };
  function archive(name) {
    const data = join(root, name);
    for (const [id, kind, file] of [['auto', 'screen', 'screen.mp4'], ['manual', 'audio', 'audio.webm'], ['remove', 'audio', 'audio.webm']]) {
      const directory = join(data, 'recordings', id);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, file), 'fixture');
      writeFileSync(join(directory, 'session.json'), JSON.stringify({
        id, status: 'completed', createdAt: '2021-01-01', endedAt: '2021-01-01',
        files: [{ id: kind, kind, name: file, status: 'ready', bytes: 7 }],
      }));
    }
    mkdirSync(join(data, 'settings'));
    writeFileSync(join(data, 'settings', 'storage-cleanup.json'), JSON.stringify({
      ...rule, enabled: true, nextRunAt: '2021-01-01T00:00:00Z',
    }));
    return data;
  }

  async function checkMain(data, legacyOrigin) {
    const child = spawn(process.execPath, ['dist/src/server/main.js'], { env: { ...process.env, DATA_DIR: data, STORAGE_ANALYZER_ORIGIN: legacyOrigin, BIND_ADDRESS: '127.0.0.1', HOST: '127.0.0.1', PORT: String(port), ACCESS_MODE: 'local', APP_PASSWORD: '', PUBLIC_ORIGIN: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = ''; child.stdout.on('data', data => log += data); child.stderr.on('data', data => log += data);
    const url = 'http://127.0.0.1:' + port;
    try {
      let healthy = false;
      for (let i = 0; i < 100; i++) {
        try { healthy = (await fetch(url + '/health')).ok; if (healthy) break; } catch {}
        if (child.exitCode !== null) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(healthy, 'Startup failed: ' + log);
      const catalog = await (await fetch(url + '/api/plugins')).json(); assert.equal(catalog.plugins[0].enabled, false);
      assert.equal(catalog.plugins.find(plugin => plugin.id === 'jira-analytics').enabled, false);
      assert.equal((await fetch(url + '/plugins/jira-analytics.js')).status, 200);
      assert.equal((await fetch(url + '/api/sessions')).status, 200);
      const request = async (path, method, body) => {
        const response = await fetch(url + '/api/' + path, {
          method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const result = await response.json();
        assert.equal(response.status, 200, JSON.stringify(result));
        return result;
      };
      const storage = await request('settings/storage', 'GET');
      assert.equal(storage.lastRun?.deletedFiles, 1);
      assert.equal(existsSync(join(data, 'recordings', 'auto', 'screen.mp4')), false);
      await request('sessions/remove', 'DELETE', {});
      assert.equal(existsSync(join(data, 'recordings', 'remove')), false);
      const plan = await request('settings/storage/preview', 'POST', { ...rule, types: ['audio'] });
      assert.equal(plan.files, 1);
      assert.equal((await request('settings/storage/cleanup', 'POST', { token: plan.token })).deletedFiles, 1);
      assert.equal(existsSync(join(data, 'recordings', 'manual', 'audio.webm')), false);
    } finally {
      if (child.exitCode === null) await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('Shutdown timed out')); }, 10000);
        child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(Error('Shutdown exit ' + code + ': ' + log)); });
        child.kill('SIGTERM');
      });
    }
  }

  const requests = [];
  const legacy = createHttpServer((req, res) => {
    requests.push(req.url);
    res.writeHead(503).end();
  });
  await new Promise(resolve => legacy.listen(0, '127.0.0.1', resolve));
  try {
    await checkMain(archive('valid-origin'), 'http://127.0.0.1:' + legacy.address().port);
    assert.deepEqual(requests, [], 'The legacy origin received a request');
    await checkMain(archive('invalid-origin'), 'invalid legacy origin');
    console.log('Compiled startup and all deletion paths passed with legacy configuration and zero requests to the legacy origin.');
  } finally {
    await new Promise(resolve => legacy.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
  await new Promise((resolve, reject) => {
    const { spawnMeetingWorker } = require('../dist/src/worker/launch');
    const directory = mkdtempSync(join(tmpdir(), 'ma-worker-smoke-'));
    const worker = spawnMeetingWorker(directory);
    let done = false;
    const timer = setTimeout(() => { worker.kill('SIGKILL'); reject(Error('Compiled worker IPC timeout')); }, 10000);
    worker.on('message', message => { if (message.type === 'done' && !message.error && message.files.length === 0) done = true; });
    worker.once('error', error => { clearTimeout(timer); reject(error); });
    worker.once('exit', code => { clearTimeout(timer); code === 0 && done ? resolve() : reject(Error('Compiled worker IPC failed: ' + readFileSync(join(directory, 'worker.log'), 'utf8'))); });
    // Exercise module loading and IPC without starting a browser or joining Zoom.
    worker.send({ type: 'stop' });
  });
  console.log('Compiled worker starts, handles stop-before-start over IPC and exits cleanly.');
})().catch(error => { console.error(error); process.exitCode = 1; });
