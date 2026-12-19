import type { Server } from 'node:http';
import type { Controller } from '../core/meetings/controller';
import type { Scheduler } from '../core/scheduling/schedules';
import type { composeServices } from './composition';

// All offsets are from the first signal. The worker has its own 55 s kill
// watchdog. Leave time to observe exit/close before Compose sends SIGKILL.
const budget = { drainMs: 45000, cleanupMs: 50000, limitMs: 58000 };

export function installShutdown(controller: Controller, scheduler: Scheduler | undefined,
    services: ReturnType<typeof composeServices>, server: Server, { drainMs, cleanupMs, limitMs } = budget) {
    let stopping = false;
    function shutdown() {
        if (stopping) return;
        stopping = true;
        const start = performance.now();
        setTimeout(() => {
            console.error('Shutdown deadline exceeded. Check interrupted operations before retrying.');
            process.exit(1);
        }, limitMs);

        controller.stopAccepting();
        const worker = controller.shutdown();
        const schedules = scheduler?.stop();
        const drainUntil = start + drainMs;
        const jobs = services.close({ drainUntil, cleanupUntil: start + cleanupMs });
        const http = new Promise<void>(resolve => server.close(() => resolve()));
        setTimeout(() => server.closeAllConnections(), Math.max(0, drainUntil - performance.now()));

        void Promise.allSettled([worker, schedules, jobs, http]).then(results => {
            const failed = results.some(result => result.status === 'rejected');
            if (failed) console.error('Server shutdown encountered an error.');
            process.exit(failed ? 1 : 0);
        });
    }
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}
