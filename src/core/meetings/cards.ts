import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { resolveInstructions, type SummarySchedule } from '../summary/instructions';
import type { Summaries } from '../summary/service';
import { assessTranscript, transcriptFingerprint } from '../summary/source';
import type { Transcriptions } from '../transcription/service';
import type { Controller } from './controller';

interface Cached<T> { version: string; value: T }

// Only cache successful projections. Reads still go through normal no-follow
// validation and interrupted-job recovery. Active jobs can differ from disk.
function project<T>(cache: Map<string, Cached<T>>, id: string, file: string, running: boolean, read: () => T): T {
    if (running) {
        cache.delete(id);
        return read();
    }
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw Error('Invalid meeting artifact');
    const version = stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : 'missing';
    const cached = cache.get(id);
    if (cached?.version === version) return cached.value;
    const value = read();
    cache.set(id, { version, value });
    return value;
}

interface TranscriptCard {
    display: ReturnType<Transcriptions['displayStatus']>;
    hash?: string;
}

export class SessionCards {
    private transcripts = new Map<string, Cached<TranscriptCard>>();
    private results = new Map<string, Cached<ReturnType<Summaries['cardSource']>>>();

    constructor(private controller: Controller, private transcriptions: Transcriptions,
        private summaries: Summaries, private schedules: () => SummarySchedule[] = () => []) {}

    private transcript(id: string, directory: string): TranscriptCard {
        return project(this.transcripts, id, join(directory, 'transcription.json'), this.transcriptions.isRunning(id), () => {
            const state = this.transcriptions.get(id);
            const { transcript } = assessTranscript(state);
            return { display: this.transcriptions.displayStatus(state), hash: transcript && transcriptFingerprint(transcript) };
        });
    }

    private statuses(id: string, prompt: string) {
        let input: TranscriptCard = { display: { status: 'failed' } };
        let summary: { status: string; stale: boolean } = { status: 'failed', stale: false };
        let directory: string;
        try {
            directory = this.controller.getSessionDirectory(id);
        } catch {
            return { transcription: input.display, summary };
        }
        try {
            input = this.transcript(id, directory);
        } catch { this.transcripts.delete(id); }
        try {
            const { status, result } = project(this.results, id, join(directory, 'summary.json'),
                this.summaries.isRunning(id), () => this.summaries.cardSource(id));
            summary = { status, stale: !!result && (input.hash !== result.transcriptHash || prompt !== result.prompt) };
        } catch { this.results.delete(id); }
        return { transcription: input.display, summary };
    }

    async list() {
        const inputs = this.controller.cardInputs();
        const ids = new Set(inputs.map(s => s.id));
        for (const cache of [this.transcripts, this.results])
            for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);

        const schedules = this.schedules();
        const cards = [];
        let deadline = performance.now() + 8;
        for (const input of inputs) {
            // Let timers and other requests run even on a cold archive.
            if (performance.now() >= deadline) {
                await setImmediate();
                deadline = performance.now() + 8;
            }
            const { summaryPrompt, scheduleId, ...card } = input;
            const { prompt } = resolveInstructions(input, schedules);
            cards.push({ ...card, ...this.statuses(card.id, prompt) });
        }
        return cards;
    }
}
