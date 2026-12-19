import { STTRegistry } from '../../src/providers/stt/registry';
import { DeepgramProvider } from '../../src/providers/stt/deepgram';
import { LLMRegistry } from '../../src/providers/llm/registry';
import { OpenAIProvider } from '../../src/providers/llm/openai';
import { ZaiProvider } from '../../src/providers/llm/zai';
import { Transcriptions as CoreTranscriptions } from '../../src/core/transcription/service';
import { Summaries as CoreSummaries } from '../../src/core/summary/service';
import { generateSummary as generate } from '../../src/core/summary/generate';
import type { Controller } from '../../src/core/meetings/controller';
import type { DeepgramSettings } from '../../src/infrastructure/settings/deepgram';
import type { AISettings } from '../../src/infrastructure/settings/ai';
import type { SummarySchedule } from '../../src/core/summary/instructions';
export const llms = (transport: typeof fetch = fetch) => new LLMRegistry([new OpenAIProvider(() => true, transport), new ZaiProvider(() => true, transport)]);
export class Transcriptions extends CoreTranscriptions {
    constructor(c: Controller, s: DeepgramSettings, t?: typeof fetch) { super(c, new STTRegistry([new DeepgramProvider(() => s.connection(), t)]), 'deepgram'); }
}
export class Summaries extends CoreSummaries {
    constructor(c: Controller, t: CoreTranscriptions, a: AISettings, f?: typeof fetch, s: () => SummarySchedule[] = () => []) { super(c, t, a, new LLMRegistry([new OpenAIProvider(() => !!a.key('openai'), f), new ZaiProvider(() => !!a.key('zai'), f)]), s); }
}
export const generateSummary = (input: Parameters<typeof generate>[0], transport?: typeof fetch, progress?: Parameters<typeof generate>[2]) => generate(input, llms(transport).get(input.provider), progress);
