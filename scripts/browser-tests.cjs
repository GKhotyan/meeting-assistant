const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');

const groups = {
  default: [
    'plugins', 'screen-ocr', 'ai-screen-analysis', 'jira', 'jira-additional', 'jira-analytics', 'cycle-time-insights', 'issue-insights', 'outgoing-webhooks',
    'workspace', 'projects', 'integration-review', 'transcription', 'whisper',
    'summary', 'deepgram', 'ai-settings', 'recording-files', 'storage',
    'compact-meetings', 'read-only', 'schedules', 'ai-processing', 'automation', 'attempts', 'zoom-settings',
  ],
  container: ['capture', 'window', 'popups', 'scroll', 'zoom-container'],
};
const testDirectory = join(__dirname, '../tests');
const testPath = name => join(testDirectory, 'browser-' + name + '.cjs');
const registered = Object.values(groups).flat().map(testPath).sort();
const discovered = readdirSync(testDirectory, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && /^browser-.*\.cjs$/.test(entry.name))
  .map(entry => join(entry.parentPath, entry.name)).sort();
assert.deepEqual(registered, discovered, 'Register each browser-*.cjs exactly once in the browser test groups');

const group = process.argv[2] ?? 'default';
if (group === '--check') {
  console.log(`Browser registration passed: ${groups.default.length} default, ${groups.container.length} container`);
  process.exit(0);
}
assert.ok(Object.hasOwn(groups, group), 'Unknown browser test group: ' + group);
for (const name of groups[group]) {
  console.log('Browser regression: ' + name);
  const result = spawnSync(process.execPath, [testPath(name)], { stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_MODULE: require.resolve('playwright') } });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
