import { fork } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { meetingWorkerEnvironment } from '../infrastructure/recording-environment';

export function spawnMeetingWorker(directory: string, locks: number[] = []) {
    const log = openSync(join(directory, 'worker.log'), 'wx', 0o600);
    try {
        return fork(join(__dirname, 'main.js'), locks.length ? ['--storage-locks'] : [], {
            stdio: ['ignore', log, log, 'ipc', ...locks],
            // Node copies this variable even with an explicit env unless it is overridden.
            env: { ...meetingWorkerEnvironment(), NODE_V8_COVERAGE: undefined },
            // In particular, do not replay a server-side --env-file or a preload.
            execArgv: [],
        });
    } finally {
        closeSync(log);
    }
}
