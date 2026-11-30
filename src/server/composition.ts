import { ZoomConnection } from '../providers/meeting/zoom/connection';
import type { Controller, MeetingAccountStore } from '../core/meetings/controller';
import { ZoomSettings, validateZoomState } from '../infrastructure/settings/zoom-settings';
import { AISettings } from '../infrastructure/settings/ai';
import { DeepgramSettings } from '../infrastructure/settings/deepgram';
import { Transcriptions } from '../core/transcription/service';
import { Summaries } from '../core/summary/service';
import { WhisperProvider } from '../providers/stt/whisper';
import { STTRegistry } from '../providers/stt/registry';
import { DeepgramProvider } from '../providers/stt/deepgram';
import { LLMRegistry } from '../providers/llm/registry';
import { OpenAIProvider } from '../providers/llm/openai';
import { ZaiProvider } from '../providers/llm/zai';
import { PluginManager } from '../plugin-manager/manager';
import { builtInPlugins } from '../plugins';
import { ScopedStore } from '../infrastructure/storage/scoped-store';
import type { SummarySchedule } from '../core/summary/instructions';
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
    aiFetch?: typeof fetch;
    schedules?: () => SummarySchedule[];
} = {}) {
    const zoom = options.zoom ?? new ZoomConnection(controller.root);
    const ai = new AISettings(controller.root), deepgram = new DeepgramSettings(controller.root);
    const whisper = new WhisperProvider(options.whisperOrigin);
    const stt = new STTRegistry([new DeepgramProvider(deepgram, options.deepgramFetch), whisper]);
    const llm = new LLMRegistry([new OpenAIProvider(() => !!ai.key('openai'), options.aiFetch), new ZaiProvider(() => !!ai.key('zai'), options.aiFetch)]);
    const transcriptions = new Transcriptions(controller, stt, 'deepgram', controller.events);
    const extensions = { dispatch: (event: PluginEvent) => controller.events.dispatch(event), beforeSummaryGeneration: (id: string) => plugins.beforeSummaryGeneration(id) };
    const summaries = new Summaries(controller, transcriptions, ai, llm, options.schedules, extensions);
    const storage = new ScopedStore(controller.root);
    const plugins: PluginManager = new PluginManager(controller.root, builtInPlugins,
        id => createPluginContext(id, controller, transcriptions, summaries, () => plugins.settings(id), storage));
    const unsubscribe = controller.events.subscribe(plugins);
    const ready = plugins.start();
    return { zoom, ai, deepgram, whisper, stt, llm, transcriptions, summaries, plugins, ready, close: async () => { unsubscribe(); await plugins.close(); await zoom.close(); } };
}
