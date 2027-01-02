import { lstatSync } from 'node:fs';
import { transcriptKeys } from '../plugins/jira';
import { readTranscriptionFile } from '../core/transcription/service';
import { transcriptFingerprint } from '../core/summary/source';
import { ensure } from '../infrastructure/storage/issue-insights/errors';

export type TranscriptFile = { path: string; stamp: string; jiraProjectKey?: string };
export type TranscriptVersion = { transcriptVer: string; audioFile: string; audioFileId?: string; keys?: string[] };

export function transcriptFile(path: string): TranscriptFile {
    const s = lstatSync(path, { bigint: true });
    ensure(s.isFile() && s.nlink === 1n && (s.mode & 0o400n) !== 0n, 'denied');
    return { path, stamp: [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size, s.mode, s.nlink].join('/') };
}

export function readSource(file: TranscriptFile) {
    ensure(transcriptFile(file.path).stamp === file.stamp, 'stale');
    const { transcript } = readTranscriptionFile(file.path);
    ensure(transcript && transcriptFile(file.path).stamp === file.stamp, 'stale');
    const { audioFile, audioFileId } = transcript;
    const keys = file.jiraProjectKey === undefined ? undefined : transcriptKeys(transcript.text, file.jiraProjectKey);
    return { transcript, version: { transcriptVer: transcriptFingerprint(transcript), audioFile, audioFileId, keys } };
}

export function scanVersion(file: TranscriptFile): TranscriptVersion | null {
    try { return readSource(file).version; } catch { return null; }
}
