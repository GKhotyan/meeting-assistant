import { SessionCards } from '../core/meetings/cards';
import { MediaCleanup } from '../core/recording/cleanup';
import { StorageSettings } from './storage-settings';
import { analyzerActivity } from './analyzer-activity';
import { ZoomConnection } from '../providers/meeting/zoom/connection';
import type { Controller, MeetingAccountStore } from '../core/meetings/controller';
import { ZoomSettings, validateZoomState } from '../infrastructure/settings/zoom-settings';
import { AISettings } from '../infrastructure/settings/ai';
import { CompatibleModelSettings } from '../infrastructure/settings/compatible-models';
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
import { OpenAICompatibleProvider } from '../providers/llm/openai-compatible';
import { ZaiProvider } from '../providers/llm/zai';
import { PluginManager } from '../plugin-manager/manager';
import { AppError } from '../core/meetings/types';
import { createBuiltInPlugins, meetingDataKeys } from '../plugins';
import { createScreenOcrIssueKeysV1 } from '../plugins/screen-ocr';
import { createAiScreenIssueKeysV1 } from '../plugins/ai-screen-analysis';
import { webhookConnection } from '../infrastructure/settings/outgoing-webhooks';
import { jiraConnection } from '../infrastructure/settings/jira';
import { ScopedStore } from '../infrastructure/storage/scoped-store';
import { LLMUsage } from '../infrastructure/storage/llm-usage';
import type { SummarySchedule } from '../core/summary/instructions';
import type { AutomationConfig } from '../core/automation/workflow';
import { composeAutomation } from './automation';
import type { PluginEvent } from '../plugin-sdk';
import {createPluginContext} from './plugin-context';
import { createPluginImageAnalysis } from './plugin-image-analysis';
import { createPluginSummaryAnalysis } from './plugin-summary-analysis';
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
    const compatibleModels = new CompatibleModelSettings(controller.root);
    const ai: AISettings = new AISettings(controller.root, compatibleModels,
        (provider, model, effort) => llm.get(provider).describe(model, effort));
    const deepgram = new DeepgramSettings(controller.root);
    const whisperSettings = new LocalSTTSettings(controller.root, 'whisper', options.whisperOrigin);
    const whisper = new WhisperProvider(() => whisperSettings.address());
    const gigaamSettings = new LocalSTTSettings(controller.root, 'gigaam', options.gigaamOrigin);
    const gigaam = new GigaAMProvider(() => gigaamSettings.address());
    const localSTT = {
        whisper: { provider: whisper, settings: whisperSettings },
        gigaam: { provider: gigaam, settings: gigaamSettings },
    };
    const stt = new STTRegistry([new DeepgramProvider(deepgram, options.deepgramFetch), whisper, gigaam]);
    const storage = new ScopedStore(controller.root);
    const llmUsage = new LLMUsage(storage);
    const llm = new LLMRegistry([
        new OpenAIProvider(() => !!ai.key('openai'), options.aiFetch, llmUsage.record),
        new ZaiProvider(() => !!ai.key('zai'), options.aiFetch, llmUsage.record),
    ], () => compatibleModels.profiles().map(profile => new OpenAICompatibleProvider(profile, options.aiFetch, llmUsage.record)));
    const imageAnalysis = createPluginImageAnalysis(ai, compatibleModels, llm);
    const transcriptions = new Transcriptions(controller, stt, 'deepgram', controller.events);
    const extensions = { dispatch: (event: PluginEvent) => controller.events.dispatch(event), beforeSummaryGeneration: (id: string) => plugins.beforeSummaryGeneration(id) };
    const summaries = new Summaries(controller, transcriptions, ai, llm, options.schedules, extensions);
    const sessionCards = new SessionCards(controller, transcriptions, summaries, options.schedules);
    const jiraSummaryAnalysis = createPluginSummaryAnalysis(summaries, ai, llm);
    const overviews = new ProjectOverviews(summaries, ai, llm, new ProjectAnswerHistory(controller.root));
    const screenOcrIssueKeys = createScreenOcrIssueKeysV1(storage);
    const aiScreenIssueKeys = createAiScreenIssueKeysV1(storage);
    const jiraIssueSources = [
        { id: 'screen-ocr', title: 'Screen OCR', read: screenOcrIssueKeys.read },
        { id: 'ai-screen-analysis', title: 'AI Screen Analysis', read: aiScreenIssueKeys.read },
    ];
    const jira = {
        connection: jiraConnection(controller.root),
        issueKeys: screenOcrIssueKeys.read,
        hasIssueTimeline: screenOcrIssueKeys.hasReport,
        issueSources: (meetingId: string) => jiraIssueSources.flatMap(({ id, title, read }) => {
            try {
                const keys = read(meetingId);
                return keys.length ? [{ id, title, keys }] : [];
            } catch {
                // An unreadable report must not hide another source.
                return [];
            }
        }),
    };
    const outgoingWebhooks = {
        connection: webhookConnection(controller.root),
        savedSummary: (id: string) => summaries.savedArtifact(id),
    };
    const pluginJobs = new Map<string, number>();
    const onPluginActivity = (id: string, busy: boolean) => {
        const count = (pluginJobs.get(id) ?? 0) + (busy ? 1 : -1);
        if (count > 0) pluginJobs.set(id, count);
        else pluginJobs.delete(id);
    };
    const plugins: PluginManager = new PluginManager(controller.root, createBuiltInPlugins(options.jiraFetch, onPluginActivity),
        id => createPluginContext(id, controller, transcriptions, summaries, () => plugins.settings(id), storage,
            plugins.get(id).capabilities.includes('screenshots:read'), id === 'jira' ? jira : undefined,
            id === 'outgoing-webhooks' ? outgoingWebhooks : undefined,
            id === 'ai-screen-analysis' && plugins.get(id).capabilities.includes('llm:analyze-image') ? imageAnalysis : undefined,
            id === 'jira' && plugins.get(id).capabilities.includes('llm:analyze-summary') ? jiraSummaryAnalysis : undefined));
    const unsubscribe = controller.events.subscribe(plugins);
    const ready = plugins.start();
    const { automation, closeAutomation } = composeAutomation(controller, transcriptions, summaries, plugins, options.schedules ?? (() => []), ready);
    const cleanup = new MediaCleanup(controller,
        (id, file) => transcriptions.hasSavedTranscript(id, file),
        id => transcriptions.isRunning(id) || summaries.isRunning(id) || automation.isRunning(id) || pluginJobs.has(id),
        analyzerActivity(options.storageAnalyzerOrigin));
    const removeMeetingData = (id: string) => {
        const index = meetingDataKeys(id, jiraIssueSources.map(source => source.id));
        try {
            storage.removeFiles(index.flatMap(({ plugin, keys }) => keys.map(key => ['plugins', plugin, key + '.json'])));
        } catch {
            throw new AppError(503, 'Plugin data cleanup is incomplete. Check storage and retry deletion. The recording folder was kept.');
        }
    };
    const deleteMeeting = (id: string) => cleanup.deleteMeeting(id, removeMeetingData);
    const storageSettings = new StorageSettings(storage, cleanup);
    return { sessionCards, cleanup, storageSettings, zoom, ai, compatibleModels, deepgram, localSTT, stt, llm, llmUsage, transcriptions, summaries, overviews, plugins, automation, deleteMeeting, ready, close: async () => { storageSettings.close(); closeAutomation(); unsubscribe(); await plugins.close(); await zoom.close(); } };
}
