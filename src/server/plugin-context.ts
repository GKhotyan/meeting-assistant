import type { MeetingReader } from '../core/meetings/types';
import type { Transcriptions } from '../core/transcription/service';
import type { Summaries } from '../core/summary/service';
import type { PluginContext, PluginLogEvent } from '../plugin-sdk';
import type { ScopedStore } from '../infrastructure/storage/scoped-store';
import { closeSync, createReadStream } from 'node:fs';
import { basename, join } from 'node:path';
import { readRegularFile } from '../core/read-file';
import { loadConfiguration, restoreAndRestart } from '../core/configuration-load';
import { openReadyFile } from '../core/recording/access';

export function readPluginStorage(storage: ScopedStore, parts: string[]) {
    const file = parts.join('/');
    if (file !== 'plugins/ai-screen-analysis/model-settings.json' && file !== 'plugins/ai-screen-analysis/request-policy.json')
        return storage.read(parts);
    return loadConfiguration({ file, subsystem: 'AI Screen Analysis', recovery: restoreAndRestart, status: 502 },
        () => storage.read(parts), value => value);
}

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
  stopping?: AbortSignal,
): PluginContext {
  return {
    stopping,
    jira,
    outgoingWebhooks,
    imageAnalysis,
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
              try {
                const path = join(meetings.getSessionDirectory(meetingId), file.name + '.json');
                return readRegularFile(path, 16384).toString('utf8');
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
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
        const { result, stale, status } = summaries.get(meetingId);
        if (!result) return;
        const output = result.pluginOutput;
        return Object.freeze({ text: result.text, createdAt: result.createdAt, ...(stale && { stale }),
          ...(status === 'processing' && { processing: true }),
          ...(output?.pluginId === id && { pluginOutput: { data: structuredClone(output.data) } }),
        });
      },
    },
    settings: { get: () => Object.freeze(settings()) },
    storage: {
      read: key => readPluginStorage(storage, ['plugins', id, key + '.json']),
      write(key, value) {
        const status = (value as { status?: unknown })?.status;
        const beforeDelivery = id === 'outgoing-webhooks' && key.startsWith('delivery-') && status === 'unconfirmed';
        const beforeAnalysis = (id === 'jira' || id === 'ai-screen-analysis') && status === 'running';
        storage.write(['plugins', id, key + '.json'], value, beforeDelivery || beforeAnalysis || (id === 'jira' && key.startsWith('additional-')));
      },
    },
    log(event: PluginLogEvent) {
      if (['activated', 'deactivated', 'operation-completed', 'operation-failed'].includes(event)) console.info('Plugin activity:', id, event);
    },
  };
}
