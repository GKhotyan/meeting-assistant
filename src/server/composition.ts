import { profileVersion } from '../core/llm-selection';
import { filesystemCapacity } from '../core/recording/space';
import { parseConnection } from '../plugins/jira';
import { jiraCardAccess } from './jira-card-access';
import { createInsightContext } from './issue-insights-context';
import { manualExtraction } from './issue-insights-manual';
import { createInsightsHost } from './issue-insights-host';
import { storageUsage } from './storage-usage';
import { ffmpegEnvironment } from '../infrastructure/recording-environment';
import { WorkLifecycle } from '../core/work-lifecycle';
import { SessionCards } from '../core/meetings/cards';
import { MediaCleanup } from '../core/recording/cleanup';
import { StorageSettings } from './storage-settings';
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
import { AppError, type Session } from '../core/meetings/types';
import { createBuiltInPlugins, jiraSummaryFormatting, meetingDataKeys, additionalKey, type AdditionalReader } from '../plugins';
import { createScreenOcrIssueKeysV1 } from '../plugins/screen-ocr';
import { createAiScreenIssueKeysV1, imageAutomationSettings, savedImageProvider } from '../plugins/ai-screen-analysis';
import { webhookConnection } from '../infrastructure/settings/outgoing-webhooks';
import { AnalyticsHost } from './jira-analytics-storage';
import { createJiraProjectReader, jiraCredentialTag } from './jira-project-reader';
import { jiraConnection } from '../infrastructure/settings/jira';
import { ScopedStore } from '../infrastructure/storage/scoped-store';
import { LLMUsage } from '../infrastructure/storage/llm-usage';
import type { SummarySchedule } from '../core/summary/instructions';
import type { ScheduleInput } from '../core/scheduling/schedules';
import type { AutomationConfig } from '../core/automation/workflow';
import { composeAutomation } from './automation';
import type { PluginEvent } from '../plugin-sdk';
import { createPluginContext, readPluginStorage } from './plugin-context';
import { createPluginImageAnalysis } from './plugin-image-analysis';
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
    schedules?: () => (SummarySchedule & { projectId?: string | null; automation?: AutomationConfig; jiraAdditional?: ScheduleInput['jiraAdditional'] })[];
} = {}) {
    const work = new WorkLifecycle();
    const zoom = options.zoom ?? new ZoomConnection(controller.root);
    const compatibleModels = new CompatibleModelSettings(controller.root);
    const ai: AISettings = new AISettings(controller.root, compatibleModels,
        (provider, model, effort) => llm.get(provider).describe(model, effort));
    const deepgram = new DeepgramSettings(controller.root);
    const whisperSettings = new LocalSTTSettings(controller.root, 'whisper', options.whisperOrigin);
    const whisper = new WhisperProvider(() => whisperSettings.metadata());
    const gigaamSettings = new LocalSTTSettings(controller.root, 'gigaam', options.gigaamOrigin);
    const gigaam = new GigaAMProvider(() => gigaamSettings.address());
    const localSTT = {
        whisper: { provider: whisper, settings: whisperSettings },
        gigaam: { provider: gigaam, settings: gigaamSettings },
    };
    const deepgramProvider = new DeepgramProvider(() => deepgram.connection(), options.deepgramFetch);
    const stt = new STTRegistry([deepgramProvider, whisper, gigaam]);
    const storage = new ScopedStore(controller.root);
    const pluginSettings = { read: (parts: string[]) => readPluginStorage(storage, parts) };
    const llmUsage = new LLMUsage(storage);
    const llm = new LLMRegistry([
        new OpenAIProvider(() => !!ai.key('openai'), options.aiFetch, llmUsage.record),
        new ZaiProvider(() => !!ai.key('zai'), options.aiFetch, llmUsage.record),
    ], () => compatibleModels.profiles().map(profile => new OpenAICompatibleProvider(profile, options.aiFetch, llmUsage.record)));
    controller.profileVersion = id => profileVersion(llm.get(id));
    const imageAnalysis = createPluginImageAnalysis(ai, llm, work.stopping);
    const aiScreenIssueKeys = createAiScreenIssueKeysV1(storage);
    const transcriptions = new Transcriptions(controller, stt, 'deepgram', controller.events, work);
    const extensions = {
        dispatch: (event: PluginEvent) => controller.events.dispatch(event),
        summarySources: () => plugins.summarySources(),
        beforeSummaryGeneration: (id: string) => plugins.beforeSummaryGeneration(id),
        finalFormatting: jiraSummaryFormatting,
        referenceVersion: (mid: string) => active('jira') ? additional?.read(mid, 'summary')?.fingerprint : undefined,
        manualBlocker(session: Session) {
            if (plugins.get('ai-screen-analysis').status !== 'active' ||
                !session.files.some(file => file.kind === 'screenshot' && file.status === 'ready')) return;
            try {
                if (aiScreenIssueKeys.skippedForSummary(session.id) || aiScreenIssueKeys.read(session.id).length) return;
            } catch { /* Leave the requirement in place when saved screen analysis cannot be read. */ }
            return {
                message: 'Save a full or partial AI Screen Analysis report with Jira issue keys, or select Skip AI Screen Analysis before generating a summary.',
                meetingTab: 'plugin-ai-screen-analysis-analysis',
            };
        },
    };
    const summaries = new Summaries(controller, transcriptions, ai, llm, options.schedules, extensions, work);
    const sessionCards = new SessionCards(controller, transcriptions, summaries, options.schedules);
    const overviews = new ProjectOverviews({
        savedText(id) {
            controller.assertWritable(id);
            return summaries.savedText(id);
        },
    }, ai, llm, new ProjectAnswerHistory(controller.root), work);
    const screenOcrIssueKeys = createScreenOcrIssueKeysV1(storage);
    const jiraIssueSources = [
        { id: 'screen-ocr', title: 'Screen OCR', read: screenOcrIssueKeys.read },
        { id: 'ai-screen-analysis', title: 'AI Screen Analysis', read: aiScreenIssueKeys.read },
    ];
    const jira = {
        connection: jiraConnection(controller.root),
        projectId(meetingId: string) {
            const session = controller.getRecordedSession(meetingId);
            if (!session) return;
            const schedule = session.scheduleId ? options.schedules?.().find(rule => rule.id === session.scheduleId) : undefined;
            return controller.projects.resolve(session, schedule).projectId ?? undefined;
        },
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
        work.activity(busy);
        const count = (pluginJobs.get(id) ?? 0) + (busy ? 1 : -1);
        if (count > 0) pluginJobs.set(id, count);
        else pluginJobs.delete(id);
    };
    const deleting = new Set<string>();
    const active = (id: string) => plugins.catalog().some(plugin => plugin.id === id && plugin.status === 'active');
    let additional: AdditionalReader | undefined;
    const projectReader = createJiraProjectReader({
        getConnection: jira.connection.get,
        projectExists: projectId => !!controller.projects.get(projectId),
        readScopedValue: key => storage.read(['plugins', 'jira', key + '.json']),
        jiraFetch: options.jiraFetch ?? fetch,
    });
    const cards = jiraCardAccess(storage);
    const recordedModel = (mid: string) => controller.getSession(mid)?.issueInsightsModel;
    const insights = createInsightsHost({
        meetings: controller, schedules: options.schedules ?? (() => []), work, deleting,
        models: { ai, llm, usage: llmUsage, recordedModel },
        active, context: createInsightContext(storage, cards.read, active, () => {
            const saved = parseConnection(jira.connection.get());
            if (saved) return { baseUrl: saved.baseUrl, email: saved.email };
        }, mid => additional?.read(mid, 'insights'), mid => additional?.meetingProof(mid)),
    });
    function analyticsPorts() {
        const host = new AnalyticsHost(controller.root);
        return {
            registerReader: insights.registerReader,
            insights: insights.history,
            reader: projectReader,
            credentialTag: jiraCredentialTag,
            open: host.open.bind(host),
            setup: host.setup.bind(host),
            activity: (busy: boolean) => work.activity(busy),
            stopping: work.stopping,
            close: () => host.shutdown(),
        };
    }
    const plugins: PluginManager = new PluginManager(controller.root, createBuiltInPlugins(options.jiraFetch, onPluginActivity, analyticsPorts, { ...insights.lifecycle,
        ...manualExtraction(insights.api, jira.projectId, ai, llm, mid => !!transcriptions.get(mid).transcript, recordedModel) }, {
            reader: projectReader, credentialTag: jiraCredentialTag, checkCards: cards.begin,
            register(service) { insights.cancelAnalysis(); additional = service; },
            verify(mid) {
                if (deleting.has(mid)) throw Error('Meeting deletion in progress');
                controller.verifiedRecording(mid);
            },
            publish: (mid, value, guard) => storage.writeDeferred(['plugins', 'jira', additionalKey(mid) + '.json'], value, guard),
            canWrite(mid) {
                controller.assertWritable(mid);
                return !deleting.has(mid) && filesystemCapacity(controller.root).availableBytes >= controller.recordingReserveBytes + 1024 * 1024;
            },
            activity: onPluginActivity, invalidate: insights.invalidate,
        }),
        id => createPluginContext(id, controller, transcriptions, summaries, () => plugins.settings(id), storage,
            plugins.get(id).capabilities.includes('screenshots:read'), id === 'jira' ? jira : undefined,
            id === 'outgoing-webhooks' ? outgoingWebhooks : undefined,
            id === 'ai-screen-analysis' && plugins.get(id).capabilities.includes('llm:analyze-image') ? imageAnalysis : undefined,
            work.stopping),
        undefined, id => controller.assertWritable(id), work);
    let starting = true;
    const ready = (controller.readOnly ? Promise.resolve() : plugins.start().then(insights.started))
        .then(() => { starting = false; });
    const unsubscribeSources = controller.events.subscribe({
        async dispatch(event) {
            if (event.type === 'transcript.completed') insights.invalidate(event.meetingId);
            if (!starting && !additional) return;
            // A live scheduler tick may precede plugin startup. Capture its rule synchronously.
            // Neither plugin startup nor a Jira operation is awaited by the recorder.
            let config: ScheduleInput['jiraAdditional'];
            if (event.type === 'meeting.created') {
                const session = controller.getRecordedSession(event.meetingId);
                if (session?.scheduleId)
                    config = options.schedules?.().find(r => r.id === session.scheduleId)?.jiraAdditional;
            }
            if (starting) await ready;
            if (additional && active('jira')) additional.event(event, config?.enabled ? config : undefined);
        },
    });
    const unsubscribe = controller.events.subscribe(plugins);
    const { automation, closeAutomation } = composeAutomation(controller, transcriptions, summaries, plugins, options.schedules ?? (() => []), ready, {
        ai, compatibleModels, sttModel: deepgramProvider.model, sttKey: () => deepgram.key(),
        image: () => imageAutomationSettings(pluginSettings, imageAnalysis),
        jira: jira.connection.get, webhook: outgoingWebhooks.connection.get,
    });
    const cleanup = new MediaCleanup(controller,
        (id, file) => transcriptions.hasSavedTranscript(id, file),
        id => transcriptions.isRunning(id) || summaries.isRunning(id) || automation.isRunning(id) || pluginJobs.has(id) || insights.busy(id),
        () => ffmpegEnvironment(false));
    const cleanupFailure = () => new AppError(503,
        'Plugin data cleanup is incomplete. Check storage and retry deletion. The recording folder was kept.');
    async function deleteMeeting(id: string) {
        work.assertOpen();
        if (deleting.has(id)) throw new AppError(409, 'Meeting deletion is already in progress.');
        deleting.add(id);
        const files = meetingDataKeys(id, jiraIssueSources.map(source => source.id))
            .flatMap(({ plugin, keys }) => keys.map(key => ['plugins', plugin, key + '.json']));
        try {
            await work.track(cleanup.deleteMeeting(id, () => {
                try { storage.removeFiles(files); }
                catch { throw cleanupFailure(); }
            }, () => {
                try {
                    storage.validateRemoval(files);
                    return insights.purge(id)?.catch(() => { throw cleanupFailure(); });
                } catch { throw cleanupFailure(); }
            }));
        } finally { deleting.delete(id); }
    }
    const storageSettings = new StorageSettings(storage, cleanup);
    const measureStorage = storageUsage(controller, jiraIssueSources.map(source => source.id));
    let closing: Promise<void> | undefined;
    // Embedded servers have no process watchdog. Bound their cleanup too.
    function close(deadlines?: { drainUntil: number; cleanupUntil: number }) {
        const now = performance.now();
        return closing ??= shutdown(deadlines?.drainUntil ?? now + 1000, deadlines?.cleanupUntil ?? now + 6000);
    }
    async function shutdown(drainUntil: number, cleanupUntil: number) {
        controller.stopAccepting();
        storageSettings.close();
        unsubscribe();
        unsubscribeSources();
        const idle = Promise.all([closeAutomation(), work.drain()]);
        const remaining = (deadline: number) => Math.max(0, deadline - performance.now());
        let cancelTimer: NodeJS.Timeout | undefined;
        let cleanupTimer: NodeJS.Timeout | undefined;
        const finishJobs = async () => {
            await Promise.race([idle, new Promise<void>(resolve => { cancelTimer = setTimeout(resolve, remaining(drainUntil)); })]);
            work.cancel();
            automation.close();
            await Promise.all([idle, plugins.close()]);
            await insights.close();
        };
        try {
            const deadline = new Promise<never>((_, reject) => {
                cleanupTimer = setTimeout(() => {
                    insights.terminate();
                    reject(Error('Service cleanup timed out'));
                }, remaining(cleanupUntil));
            });
            const results = await Promise.race([Promise.allSettled([finishJobs(), zoom.close()]), deadline]);
            if (results.some(result => result.status === 'rejected')) throw Error('Service shutdown failed');
        } finally {
            clearTimeout(cancelTimer);
            clearTimeout(cleanupTimer);
        }
    }
    return { issueInsights: insights.api, imageProvider: () => savedImageProvider(pluginSettings), stopping: work.stopping, close, sessionCards, cleanup, storageSettings, measureStorage, zoom, ai, compatibleModels, deepgram, localSTT, stt, llm, llmUsage, transcriptions, summaries, overviews, plugins, automation, deleteMeeting, ready };
}
