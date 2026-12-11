const { spawnSync } = require('node:child_process');
const tests = ['plugins', 'screen-ocr', 'ai-screen-analysis', 'jira', 'outgoing-webhooks', 'workspace', 'projects', 'integration-review', 'transcription', 'whisper', 'summary', 'deepgram', 'ai-settings', 'recording-files', 'storage', 'compact-meetings', 'schedules', 'automation', 'attempts', 'zoom-settings'];
for (const name of tests) {
  console.log('Browser regression: ' + name);
  const result = spawnSync(process.execPath, ['tests/browser-' + name + '.cjs'], { stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_MODULE: require.resolve('playwright') } });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
