import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import { isJiraTimelineReport, jiraTimelineReportKey } from './report';
import type { PluginContext, ReadyScreenshot } from '../../../../plugin-sdk';

const sourceDirectory = existsSync(join(__dirname, 'jira_ocr')) ? __dirname :
    resolve(__dirname, '../../../../../../src/plugins/screen-ocr/scenarios/jira-issue-timeline');
const maxOutput = 900 * 1024;
class InvalidOcrReport extends Error {}

function python(args: string[], signal: AbortSignal, progress?: (processed: number, total: number) => void): Promise<string> {
    signal.throwIfAborted();
    const executable = process.env.SCREEN_OCR_PYTHON;
    if (!executable) return Promise.reject(Error('OCR is not configured'));
    return new Promise((resolve, reject) => {
        const child = spawn(executable, ['-B', '-m', 'jira_ocr', ...args], {
            cwd: sourceDirectory, detached: true, stdio: ['ignore', 'pipe', progress ? 'pipe' : 'ignore'],
        });
        const chunks: Buffer[] = [];
        let size = 0;
        const stop = () => {
            if (child.pid) {
                try { process.kill(-child.pid, 'SIGKILL'); }
                catch { /* The process group already exited. */ }
            }
        };
        signal.addEventListener('abort', stop, { once: true });
        if (progress && child.stderr) {
            createInterface({ input: child.stderr }).on('line', line => {
                const match = /^progress (\d+)\/(\d+)$/.exec(line);
                if (match) progress(Number(match[1]), Number(match[2]));
            });
        }
        child.stdout!.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxOutput) stop();
            else chunks.push(chunk);
        });
        child.once('error', reject);
        child.once('close', code => {
            signal.removeEventListener('abort', stop);
            if (code === 0 && !signal.aborted && size <= maxOutput) resolve(Buffer.concat(chunks).toString('utf8'));
            else reject(Error('OCR process did not complete'));
        });
    });
}

async function analyze(frames: readonly ReadyScreenshot[], signal: AbortSignal, progress: (processed: number, total: number) => void) {
    const directory = await mkdtemp(join(tmpdir(), 'screen-ocr-'));
    try {
        for (const frame of frames) {
            signal.throwIfAborted();
            if (basename(frame.name) !== frame.name || !/^[^\\/]+\.(jpg|jpeg|png)$/i.test(frame.name))
                throw Error('Invalid screenshot name');
            const path = join(directory, frame.name);
            await pipeline(frame.open(), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
            const sidecar = frame.readSidecar();
            if (sidecar !== undefined) await writeFile(path + '.json', sidecar, { flag: 'wx', mode: 0o600 });
        }
        const result: unknown = JSON.parse(await python([directory], signal, progress));
        if (!isJiraTimelineReport(result)) throw new InvalidOcrReport();
        return result;
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

export function createJiraTimeline() {
    let running: { meetingId: string; abort: AbortController; done: Promise<void>; progress: { processed: number; total: number } } | undefined;
    let failure: { meetingId: string; error?: 'invalid-report' } | undefined;
    let activation = 0;
    const status = (context: PluginContext, id: string, engineAvailable: boolean) => ({
        engineAvailable,
        status: running?.meetingId === id ? 'running' : failure?.meetingId === id ? 'failed' : running ? 'busy' : 'idle',
        error: failure?.meetingId === id ? failure.error : undefined,
        progress: running?.meetingId === id ? running.progress : undefined,
        result: context.storage.read(jiraTimelineReportKey(id)),
    });
    let lastProbe: { until: number; ready: boolean } | undefined;
    async function probe(signal: AbortSignal, refresh = false) {
        if (!refresh && lastProbe && lastProbe.until > Date.now()) return lastProbe.ready;
        const ready = await python(['--check'], AbortSignal.any([signal, AbortSignal.timeout(2000)]))
            .then(() => true, () => false);
        if (!signal.aborted) lastProbe = { until: Date.now() + 15000, ready };
        return ready;
    }
    return {
        async status(context: PluginContext, id: string, signal: AbortSignal) {
            return status(context, id, await probe(signal));
        },
        async start(context: PluginContext, id: string, signal: AbortSignal) {
            const current = activation;
            if (running) return status(context, id, true);
            const available = await probe(signal, true);
            signal.throwIfAborted();
            if (current !== activation || !available || running) return status(context, id, available);
            const frames = context.screenshots?.list(id) ?? [];
            if (!frames.length) return { ...status(context, id, true), status: 'no-frames' };
            const abort = new AbortController();
            const jobSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(60 * 60 * 1000)]);
            failure = undefined;
            const progress = { processed: 0, total: frames.length };
            const done = analyze(frames, jobSignal, (processed, total) => {
                if (total === progress.total && processed >= progress.processed && processed <= total)
                    progress.processed = processed;
            }).then(result => {
                jobSignal.throwIfAborted();
                context.storage.write(jiraTimelineReportKey(id), result);
            }).catch(error => {
                if (!abort.signal.aborted)
                    failure = { meetingId: id, error: error instanceof InvalidOcrReport ? 'invalid-report' : undefined };
            }).finally(() => { running = undefined; });
            running = { meetingId: id, abort, done, progress };
            return status(context, id, true);
        },
        async stop() {
            activation++;
            lastProbe = undefined;
            running?.abort.abort();
            await running?.done;
        },
    };
}
