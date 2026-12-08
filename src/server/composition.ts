import { MediaCleanup } from '../core/recording/cleanup';
import { StorageSettings } from './storage-settings';
import { analyzerActivity } from './analyzer-activity';
import { ZoomConnection } from '../providers/meeting/zoom/connection';
import type { Controller, MeetingAccountStore } from '../core/meetings/controller';
import { ZoomSettings, validateZoomState } from '../infrastructure/settings/zoom-settings';
import { AISettings } from '../infrastructure/settings/ai';
import { DeepgramSettings } from '../infrastructure/settings/deepgram';
import { LocalSTTSettings } from '../infrastructure/settings/local-stt';
import { Transcriptions } from '../core/transcription/service';
import { ProjectAnswerHistory } from '../core/projects/answer-history';
import { ProjectOverviews } from '../core/projects/overview';
import { Summaries } from '../core/summary/service';
import { WhisperProvider } from '../providers/stt/whisper';
import { GigaAMProvider } from '../providers/stt/gigaam';
import { STTRegistry } from '../providers/stt/registry';
import { DeepgramProvider } from '../providers/stt/deepgram';
import { LLMRegistry } from '../providers/llm/registry';
import { OpenAIProvider } from '../providers/llm/openai';
import { ZaiProvider } from '../providers/llm/zai';
import { PluginManager } from '../plugin-manager/manager';
import { createBuiltInPlugins } from '../plugins';
import { createScreenOcrIssueKeysV1 } from '../plugins/screen-ocr';
import { webhookConnection } from '../infrastructure/settings/outgoing-webhooks';
import { jiraConnection } from '../infrastructure/settings/jira';
import { ScopedStore } from '../infrastructure/storage/scoped-store';
import type { SummarySchedule } from '../core/summary/instructions';
import type { AutomationConfig } from '../core/automation/workflow';
import { composeAutomation } from './automation';
import type { PluginEvent } from '../plugin-sdk';
import {createPluginContext} from './plugin-context';
export function meetingAccounts(root: string): MeetingAccountStore {
    const store = new ZoomSettings(root);
    return { connectionSession: () => store.connectionSession(), session: () => store.session(), recoveryAccount: () => store.recoveryAccount(), markExpired: () => store.markExpired(),
        saveRecovered: (account, state) => { const current = store.recoveryAccount(); return !!current && current.revision === account.revision && store.saveRecovered(current, validateZoomState(state)); } };
}
export function composeServices(controller: Controller, options: {
    zoom?: ZoomConnection;
    deepgramFetch?: typeof fetch;
    whisperOrigin?: string;
    gigaamOrigin?: string;
    aiFetch?: typeof fetch;
    jiraFetch?: typeof fetch;
    storageAnalyzerOrigin?: string;
    schedules?: () => (SummarySchedule & { automation?: AutomationConfig })[];
} = {}) {
    const zoom = options.zoom ?? new ZoomConnection(controller.root);
    const ai = new AISettings(controller.root), deepgram = new DeepgramSettings(controller.root);
    const whisperSettings = new LocalSTTSettings(controller.root, 'whisper', options.whisperOrigin);
    const whisper = new WhisperProvider(() => whisperSettings.address());
    const gigaamSettings = new LocalSTTSettings(controller.root, 'gigaam', options.gigaamOrigin);
    const gigaam = new GigaAMProvider(() => gigaamSettings.address());
    const localSTT = {
        whisper: { provider: whisper, settings: whisperSettings },
        gigaam: { provider: gigaam, settings: gigaamSettings },
    };
    const stt = new STTRegistry([new DeepgramProvider(deepgram, options.deepgramFetch), whisper, gigaam]);
    const llm = new LLMRegistry([new OpenAIProvider(() => !!ai.key('openai'), options.aiFetch), new ZaiProvider(() => !!ai.key('zai'), options.aiFetch)]);
    const transcriptions = new Transcriptions(controller, stt, 'deepgram', controller.events);
    const extensions = { dispatch: (event: PluginEvent) => controller.events.dispatch(event), beforeSummaryGeneration: (id: string) => plugins.beforeSummaryGeneration(id) };
    const summaries = new Summaries(controller, transcriptions, ai, llm, options.schedules, extensions);
    const overviews = new ProjectOverviews(summaries, ai, llm, new ProjectAnswerHistory(controller.root));
    const storage = new ScopedStore(controller.root);
    const screenOcrIssueKeys = createScreenOcrIssueKeysV1(storage);
    const jira = {
        connection: jiraConnection(controller.root),
        issueKeys: screenOcrIssueKeys.read,
        hasIssueTimeline: screenOcrIssueKeys.hasReport,
    };
    const outgoingWebhooks = {
        connection: webhookConnection(controller.root),
        savedSummary: (id: string) => summaries.savedArtifact(id),
    };
    const scanningScreenshots = new Set<string>();
    const onScreenOcrActivity = (id: string, busy: boolean) => {
        if (busy) scanningScreenshots.add(id);
        else scanningScreenshots.delete(id);
    };
    const plugins: PluginManager = new PluginManager(controller.root, createBuiltInPlugins(options.jiraFetch, onScreenOcrActivity),
        id => createPluginContext(id, controller, transcriptions, summaries, () => plugins.settings(id), storage,
            plugins.get(id).capabilities.includes('screenshots:read'), id === 'jira' ? jira : undefined,
            id === 'outgoing-webhooks' ? outgoingWebhooks : undefined));
    const unsubscribe = controller.events.subscribe(plugins);
    const ready = plugins.start();
    const { automation, closeAutomation } = composeAutomation(controller, transcriptions, summaries, plugins, options.schedules ?? (() => []), ready);
    const cleanup = new MediaCleanup(controller,
        (id, file) => transcriptions.hasSavedTranscript(id, file),
        id => transcriptions.isRunning(id) || summaries.isRunning(id) || automation.isRunning(id) || scanningScreenshots.has(id),
        analyzerActivity(options.storageAnalyzerOrigin));
    const storageSettings = new StorageSettings(storage, cleanup);
    return { cleanup, storageSettings, zoom, ai, deepgram, localSTT, stt, llm, transcriptions, summaries, overviews, plugins, automation, ready, close: async () => { storageSettings.close(); closeAutomation(); unsubscribe(); await plugins.close(); await zoom.close(); } };
}
