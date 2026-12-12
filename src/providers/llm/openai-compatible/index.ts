import { completeChat, type RecordChatUsage } from '../chat-provider';
import type { LLMInput, LLMProvider } from '../types';

interface Connection {
    id: string;
    name: string;
    baseUrl: string;
    apiKey?: string;
}

const outputTokens = 4096;

export class OpenAICompatibleProvider implements LLMProvider {
    readonly id: string;
    readonly name: string;

    constructor(private connection: Connection, private transport: typeof fetch = fetch, private recordUsage?: RecordChatUsage) {
        this.id = connection.id;
        this.name = connection.name;
    }

    availability() { return { configured: true }; }
    // Compatible catalogs do not advertise input modalities consistently.
    supportsImageInput() { return true; }

    describe() {
        return { contextTokens: 16384, outputTokens, contextFallback: true, reasoningEfforts: ['default'] };
    }

    generate(input: LLMInput) {
        const { id, apiKey, baseUrl } = this.connection;
        return completeChat({ id, name: 'The OpenAI-compatible server', usageName: this.name, apiKey, endpoint: baseUrl + '/chat/completions' },
            input, { max_tokens: outputTokens }, this.transport, this.recordUsage);
    }
}
