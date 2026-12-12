import type { MeetingReader } from '../core/meetings/types';
import type { Transcriptions } from '../core/transcription/service';
import type { Summaries } from '../core/summary/service';
import type { PluginContext, PluginLogEvent } from '../plugin-sdk';
import type { ScopedStore } from '../infrastructure/storage/scoped-store';
import { closeSync, constants, createReadStream, fstatSync, openSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { openReadyFile } from '../core/recording/access';

/** The server adapts internal services into the deliberately narrow public SDK. */
export function createPluginContext(
  id: string,
  meetings: MeetingReader,
  transcriptions: Pick<Transcriptions, 'get'>,
  summaries: Pick<Summaries, 'get'>,
  settings: () => Record<string, unknown>,
  storage: ScopedStore,
  canReadScreenshots = false,
  jira?: PluginContext['jira'],
  outgoingWebhooks?: PluginContext['outgoingWebhooks'],
  imageAnalysis?: PluginContext['imageAnalysis'],
  summaryTextAnalysis?: PluginContext['summaryTextAnalysis'],
): PluginContext {
  return {
    jira,
    outgoingWebhooks,
    imageAnalysis,
    summaryTextAnalysis,
    screenshots: canReadScreenshots ? {
      list(meetingId) {
        return (meetings.getSession(meetingId)?.files ?? [])
          .filter(file => file.kind === 'screenshot' && file.status === 'ready')
          .map(file => Object.freeze({
            id: file.id,
            name: file.name,
            open() {
              const opened = openReadyFile(meetings, meetingId, file.id);
              if (opened.file.kind !== 'screenshot' || opened.file.name !== file.name) {
                closeSync(opened.fd);
                throw Error('Screenshot changed');
              }
              return createReadStream('', { fd: opened.fd, autoClose: true });
            },
            readSidecar() {
              if (basename(file.name) !== file.name || file.name.includes('\\')) throw Error('Invalid screenshot name');
              let fd: number | undefined;
              try {
                fd = openSync(join(meetings.getSessionDirectory(meetingId), file.name + '.json'),
                  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
                const stat = fstatSync(fd);
                if (!stat.isFile() || stat.size > 16384) throw Error('Invalid screenshot metadata');
                return readFileSync(fd, 'utf8');
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
              } finally {
                if (fd !== undefined) closeSync(fd);
              }
            },
          }));
      },
    } : undefined,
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
        const { result, stale } = summaries.get(meetingId);
        return result ? Object.freeze({ text: result.text, createdAt: result.createdAt, ...(stale && { stale }) }) : undefined;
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
