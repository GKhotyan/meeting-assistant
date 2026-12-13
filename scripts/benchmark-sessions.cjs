// node --import tsx scripts/benchmark-sessions.cjs [cards|conditional]
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { Controller } = require('../src/core/meetings/controller.ts');
const { createApp } = require('../src/server/app.ts');
const { transcriptFingerprint } = require('../src/core/summary/source.ts');
const { DEFAULT_SUMMARY_PROMPT } = require('../src/core/summary/prompt.ts');
const mode = process.argv[2] ?? 'legacy';
if (!['legacy', 'cards', 'conditional'].includes(mode)) throw Error('Expected legacy, cards or conditional');
const cards = mode !== 'legacy';

function seed(root, count) {
  const createdAt = '2026-01-01T10:00:00.000Z';
  const files = Array.from({ length: 240 }, (_, i) => ({
    id: '00000000-0000-4000-8000-' + String(i).padStart(12, '0'),
    name: 'screenshot-' + (Date.parse(createdAt) + i * 15000) + '.jpg',
    kind: 'screenshot', status: 'ready', startedAtMs: Date.parse(createdAt) + i * 15000, bytes: 123456,
  }));
  const transcript = { audioFile: 'audio.webm', language: 'en', diarize: false, model: 'nova-3', createdAt,
    text: 'a'.repeat(50000), segments: Array.from({ length: 500 }, (_, i) => ({ start: i, end: i + 1, text: 'a'.repeat(100) })) };
  const transcription = JSON.stringify({ status: 'completed', transcript });
  const summary = JSON.stringify({ status: 'completed', result: { provider: 'mock', model: 'mock', createdAt,
    text: 'Synthetic summary', prompt: DEFAULT_SUMMARY_PROMPT, transcriptHash: transcriptFingerprint(transcript) } });
  for (let i = 0; i < count; i++) {
    const id = '10000000-0000-4000-8000-' + String(i).padStart(12, '0');
    const dir = join(root, 'recordings', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, 'session.json'), JSON.stringify({ id, meetingName: 'Test ' + i,
      createdAt, botName: 'Assistant', status: 'completed', files }));
    fs.writeFileSync(join(dir, 'transcription.json'), transcription);
    fs.writeFileSync(join(dir, 'summary.json'), summary);
  }
}

async function measure(url, count, previousTag) {
  const original = fs.readFileSync;
  let reads = 0, readBytes = 0, readMs = 0, lag = 0;
  fs.readFileSync = function (...args) {
    const start = performance.now();
    const data = original.apply(this, args);
    readMs += performance.now() - start;
    reads++;
    readBytes += Buffer.byteLength(data);
    return data;
  };
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    lag = Math.max(lag, now - last - 10);
    last = now;
  }, 10);
  try {
    const start = performance.now();
    const response = await fetch(url, { headers: previousTag ? { 'If-None-Match': previousTag } : {} });
    const body = await response.arrayBuffer();
    const elapsed = performance.now() - start;
    await delay(12);
    const tag = response.headers.get('etag');
    if (previousTag) {
      if (response.status !== 304 || body.byteLength || tag !== previousTag) throw Error('Expected unchanged archive');
    } else {
      if (!response.ok || (cards && !tag)) throw Error('Unexpected response ' + response.status);
      const { sessions } = JSON.parse(Buffer.from(body).toString());
      if (sessions.length !== count || sessions.some(s => s.summary.status !== 'completed' || s.summary.stale ||
          s.transcription.status !== 'completed' || (cards ? 'files' in s : s.files.length !== 240))) throw Error('Invalid response');
    }
    return { tag, metrics: { status: response.status, bytes: body.byteLength, ms: +elapsed.toFixed(2),
      reads, readBytes, readMs: +readMs.toFixed(2), lagMs: +lag.toFixed(2) } };
  } finally {
    clearInterval(timer);
    fs.readFileSync = original;
  }
}

async function run(count) {
  const root = fs.mkdtempSync(join(tmpdir(), 'benchmark-sessions-'));
  let server;
  try {
    seed(root, count);
    server = createApp(new Controller(root, () => { throw Error('No worker'); }), { publicDir: root });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/api/sessions' + (cards ? '?view=cards' : '');
    const rows = [];
    let tag;
    for (let i = 0; i < 6; i++) {
      const result = await measure(url, count, tag);
      if (mode === 'conditional') tag = result.tag;
      rows.push(result.metrics);
    }
    console.log(process.version, count, mode);
    console.table(rows);
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
run(100).then(() => run(1000)).catch(error => { console.error(error); process.exitCode = 1; });
