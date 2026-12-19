import { lstat, opendir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { RecordingFile } from '../meetings/types';
import { filesystemCapacity } from './space';

export const recoveryChunkName = /^\d{6,}\.webm$/;
export const recordingTemporaryName = /^(?:audio-stream\.partial\.webm|audio-finalizing\.webm|screen\.partial\.mp4|screenshot-\d{6,}-\d{13}\.jpg\.partial)$|\.tmp$/;
const screenshotName = /^screenshot-\d{6,}-\d{13}\.jpg(?:\.json)?$/;

export function emptyRecordingUsage() {
    return {
        finalAudioBytes: 0, recoveryChunkBytes: 0, screenBytes: 0, screenshotBytes: 0,
        transcriptBytes: 0, summaryBytes: 0, temporaryBytes: 0,
    };
}

export async function recordingFileUsage(directory: string, files: readonly RecordingFile[]) {
    const categories = new Map<string, keyof ReturnType<typeof emptyRecordingUsage>>([
        ['audio.webm', 'finalAudioBytes'], ['screen.mp4', 'screenBytes'],
        ['transcription.json', 'transcriptBytes'], ['summary.json', 'summaryBytes'],
    ]);
    const kinds = { audio: 'finalAudioBytes', screen: 'screenBytes', screenshot: 'screenshotBytes' } as const;
    for (const file of files) {
        if (file.status !== 'ready' || basename(file.name) !== file.name || file.name.includes('\\') ||
            recordingTemporaryName.test(file.name) || !Object.hasOwn(kinds, file.kind) || categories.has(file.name)) continue;
        categories.set(file.name, kinds[file.kind]);
    }

    const usage = emptyRecordingUsage();
    for await (const entry of await opendir(directory)) {
        const path = join(directory, entry.name);
        if (entry.name === 'audio-parts' && entry.isDirectory()) {
            const parts = await directoryEntries(path);
            if (!parts) continue;
            for await (const chunk of parts) {
                if (!chunk.isFile()) continue;
                if (recoveryChunkName.test(chunk.name)) usage.recoveryChunkBytes += await regularBytes(join(path, chunk.name));
                else if (chunk.name.endsWith('.partial')) usage.temporaryBytes += await regularBytes(join(path, chunk.name));
            }
        } else if (entry.isFile()) {
            const category = categories.get(entry.name) ??
                (screenshotName.test(entry.name) ? 'screenshotBytes' : recordingTemporaryName.test(entry.name) ? 'temporaryBytes' : undefined);
            if (category) usage[category] += await regularBytes(path);
        }
    }
    return usage;
}

export async function recordingUsage(directory: string, files: readonly RecordingFile[]) {
    const { finalAudioBytes, recoveryChunkBytes, temporaryBytes } = await recordingFileUsage(directory, files);
    let availableBytes: number | undefined;
    try { availableBytes = filesystemCapacity(directory).availableBytes; }
    catch { /* The recording files can still be counted. */ }
    return { finalAudioBytes, recoveryChunkBytes, temporaryBytes, availableBytes };
}

export async function directoryEntries(path: string) {
    try {
        if ((await lstat(path)).isDirectory()) return await opendir(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
}

export async function regularBytes(path: string) {
    try {
        const stat = await lstat(path);
        return stat.isFile() && stat.nlink === 1 ? stat.size : 0;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw error;
    }
}
