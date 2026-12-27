import { scanVersion, type TranscriptFile } from './issue-insights-transcript';
import { parentPort, workerData } from 'node:worker_threads';
import type { Request, Response } from '../infrastructure/storage/issue-insights/contracts';
import { openDatabase } from '../infrastructure/storage/issue-insights/database';
import { codeOf, ensure } from '../infrastructure/storage/issue-insights/errors';
import { Repository } from '../infrastructure/storage/issue-insights/repository';

const port = parentPort!;
const send = (reply: Response) => port.postMessage(reply);

function start() {
    const file = openDatabase(workerData);
    const repository = new Repository(file);
    let closed = false;
    function close() {
        if (closed) return;
        closed = true;
        try { file.close(); } finally { port.close(); }
    }
    port.on('message', async (request: Request | { scan: TranscriptFile[] } | 'close') => {
        if (request === 'close') return close();
        if ('scan' in request) {
            port.postMessage({ type: 'versions', versions: request.scan.map(scanVersion) });
            return;
        }
        const { id, command, context } = request;
        try {
            const value = await repository.execute(command, context, () => {
                const gate = new Int32Array(new SharedArrayBuffer(4));
                send({ type: 'commit', id, gate });
                Atomics.wait(gate, 0, 0, 5000);
                const decision = Atomics.load(gate, 0);
                ensure(decision === 1, decision === -2 ? 'cancelled' : decision === -3 ? 'stale' :
                    decision === -1 ? 'denied' : 'busy');
            });
            send({ type: 'result', value });
        } catch (e) {
            const code = codeOf(e);
            send({ type: 'error', code });
            if (code === 'corrupt' || code === 'uncertain') close();
        }
    });
    send({ type: 'ready' });
}

try { start(); }
catch (e) {
    send({ type: 'error', code: codeOf(e) });
    port.close();
}
