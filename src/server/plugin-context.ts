import type { MeetingReader } from '../core/meetings/types';
import type { Transcriptions } from '../core/transcription/service';
import type { Summaries } from '../core/summary/service';
import type { PluginContext, PluginLogEvent } from '../plugin-sdk';
import type { ScopedStore } from '../infrastructure/storage/scoped-store';

/** The server adapts internal services into the deliberately narrow public SDK. */
export function createPluginContext(
  id: string,
  meetings: MeetingReader,
  transcriptions: Pick<Transcriptions, 'get'>,
  summaries: Pick<Summaries, 'get'>,
  settings: () => Record<string, unknown>,
  storage: ScopedStore,
): PluginContext {
  return {
    meetings: {
      get(meetingId) {
        const session = meetings.getSession(meetingId);
        return session ? Object.freeze({ id: session.id, meetingName: session.meetingName, status: session.status, createdAt: session.createdAt }) : undefined;
      },
    },
    transcripts: {
      get(meetingId) {
        const transcript = transcriptions.get(meetingId).transcript;
        if (!transcript) return undefined;
        return Object.freeze({
          provider: transcript.provider ?? 'deepgram', model: transcript.model,
          text: transcript.text, language: transcript.language,
          segments: Object.freeze(transcript.segments.map(segment => Object.freeze({ ...segment }))),
        });
      },
    },
    summaries: {
      get(meetingId) {
        const result = summaries.get(meetingId).result;
        return result ? Object.freeze({ text: result.text, createdAt: result.createdAt }) : undefined;
      },
    },
    settings: { get: () => Object.freeze(settings()) },
    storage: {
      read: key => storage.read(['plugins', id, key + '.json']),
      write: (key, value) => storage.write(['plugins', id, key + '.json'], value),
    },
    log(event: PluginLogEvent) {
      if (['activated', 'deactivated', 'operation-completed', 'operation-failed'].includes(event)) console.info('Plugin activity:', id, event);
    },
  };
}
