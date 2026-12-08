const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
function files(directory) { return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(directory, entry.name)) : entry.name.endsWith('.test.ts') ? [join(directory, entry.name)] : []); }
const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...files('tests').sort()], { stdio: 'inherit' });
process.exit(result.status ?? 1);
