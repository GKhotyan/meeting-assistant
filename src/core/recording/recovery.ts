import { spawn } from 'node:child_process';
import { closeSync, fsyncSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { RecordingFile, Session } from '../meetings/types';
import { openRegularFile, readJsonFile } from '../read-file';
import { writeJsonAtomic } from '../write-json';
import { recoveryChunkName } from './usage';

const finalName = 'audio.webm';
const receiptName = 'audio-finalization.json';
const protectionName = 'audio-recovery-cleanup.json';
const maxReceiptBytes = 8 * 1024 * 1024;

export function recoveryFile(path: string) {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size <= 0n) throw Error('Unsafe recovery file');
    return { path, bytes: Number(stat.size), identity: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') };
}

export function saveAudioFinalization(directory: string, sessionId: string, chunks: string[]) {
    const path = join(directory, finalName);
    const { fd } = openRegularFile(path);
    try { fsyncSync(fd); }
    finally { closeSync(fd); }
    writeJsonAtomic(join(directory, receiptName), {
        version: 1, sessionId, audio: recoveryFile(path).identity, chunks,
    }, { compact: true, durable: true, maxBytes: maxReceiptBytes });
}

export function keepFinalAudio(directory: string, file: Pick<RecordingFile, 'name' | 'kind'>) {
    if (file.kind !== 'audio' || file.name !== finalName) return false;
    try { return !!lstatSync(join(directory, protectionName), { throwIfNoEntry: false }); }
    catch { return true; }
}

export function protectFinalAudio(directory: string, sessionId: string) {
    // Persist the protection before removing even one chunk. An interrupted or
    // partially failed cleanup therefore still protects the remaining final audio.
    writeJsonAtomic(join(directory, protectionName), { version: 1, sessionId }, { durable: true });
}

export function inspectRecovery(directory: string, session: Session) {
    if (session.status !== 'completed' || session.error || !Number.isFinite(Date.parse(session.endedAt ?? ''))) return;
    try {
        const manifest: Session = readJsonFile(join(directory, 'session.json'), 32 * 1024 * 1024);
        const ready = (file: RecordingFile) =>
            file.id === 'audio' && file.kind === 'audio' && file.status === 'ready' && file.name === finalName;
        const entry = session.files.find(ready);
        if (!entry || manifest.id !== session.id || manifest.status !== 'completed' || manifest.error ||
            manifest.endedAt !== session.endedAt || !manifest.files.some(file => ready(file) && file.bytes === entry.bytes &&
                file.startedAtMs === entry.startedAtMs && file.endedAtMs === entry.endedAtMs)) return;

        const receipt = readJsonFile(join(directory, receiptName), maxReceiptBytes);
        if (receipt?.version !== 1 || receipt.sessionId !== session.id || !Array.isArray(receipt.chunks)) return;
        const audio = recoveryFile(join(directory, finalName));
        if (audio.bytes !== entry.bytes || audio.identity !== receipt.audio) return;
        const parts = join(directory, 'audio-parts');
        const stat = lstatSync(parts, { bigint: true });
        if (!stat.isDirectory()) return;
        const names = readdirSync(parts).sort();
        if (!names.length || names.length > receipt.chunks.length ||
            (names.length !== receipt.chunks.length && !keepFinalAudio(directory, entry))) return;
        const chunks = [];
        for (const name of names) {
            if (!recoveryChunkName.test(name)) return;
            const index = Number(name.slice(0, -5));
            if (!Number.isSafeInteger(index) || name !== String(index).padStart(6, '0') + '.webm') return;
            const chunk = recoveryFile(join(parts, name));
            if (chunk.identity !== receipt.chunks[index]) return;
            chunks.push(chunk);
        }
        const after = lstatSync(parts, { bigint: true });
        if (!after.isDirectory() || after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeNs !== stat.ctimeNs) return;
        return { directory, audio, chunks, partsIdentity: [stat.dev, stat.ino, stat.ctimeNs].join(':') };
    } catch { /* Missing evidence, unsafe paths and unreadable files keep recovery material. */ }
}

export type RecoverySelection = NonNullable<ReturnType<typeof inspectRecovery>>;

export function sameRecovery(first: RecoverySelection, second: RecoverySelection | undefined) {
    return !!second && first.directory === second.directory && first.audio.identity === second.audio.identity &&
        first.partsIdentity === second.partsIdentity && first.chunks.length === second.chunks.length &&
        first.chunks.every((chunk, index) => chunk.path === second.chunks[index].path && chunk.identity === second.chunks[index].identity);
}

export async function verifyFinalAudio(path: string, env: NodeJS.ProcessEnv | undefined) {
    // Decode the entire saved audio without producing another file. FFmpeg only
    // sees the open descriptor and cannot follow paths embedded in input.
    const { fd } = openRegularFile(path);
    try {
        return await new Promise<boolean>(resolve => {
            const decoder = spawn(process.env.FFMPEG || 'ffmpeg', [
                '-nostdin', '-v', 'error', '-xerror', '-err_detect', 'explode', '-abort_on', 'empty_output',
                '-protocol_whitelist', 'pipe', '-f', 'matroska', '-i', 'pipe:0', '-map', '0:a:0', '-f', 'null', '-',
            ], { stdio: [fd, 'ignore', 'pipe'], env, signal: AbortSignal.timeout(120_000), killSignal: 'SIGKILL' });
            let hasErrors = false;
            decoder.stderr!.on('data', () => { hasErrors = true; });
            decoder.on('error', () => { hasErrors = true; });
            decoder.once('close', code => resolve(code === 0 && !hasErrors));
        });
    } finally { closeSync(fd); }
}
