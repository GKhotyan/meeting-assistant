import { completeChat, type RecordChatUsage } from '../chat-provider';
import type { LLMInput, LLMProvider } from '../types';

import { createHmac, randomBytes } from 'node:crypto';

const versionKey = randomBytes(32);

interface Connection {
    id: string;
    name: string;
    baseUrl: string;
    apiKey?: string;
    model: string;
    connectionRevision?: string;
}

const outputTokens = 4096;

export class OpenAICompatibleProvider implements LLMProvider {
    readonly id: string;
    readonly name: string;

    constructor(private connection: Connection, private transport: typeof fetch = fetch, private recordUsage?: RecordChatUsage) {
        this.id = connection.id;
        this.name = connection.name;
    }

    get credentialVersion() {
        return createHmac('sha256', versionKey).update(this.connection.apiKey ?? '').digest('hex');
    }

    get destination() {
        const { baseUrl, model, connectionRevision } = this.connection;
        return { endpoint: baseUrl + '/chat/completions', model, revision: connectionRevision };
    }

    availability() { return { configured: true }; }
    // Compatible catalogs do not advertise input modalities consistently.
    supportsImageInput() { return true; }

    describe() {
        return { contextTokens: 16384, outputTokens, contextFallback: true, reasoningEfforts: ['default'] };
    }

    generate(input: LLMInput) {
        const { id, apiKey } = this.connection;
        return completeChat({ id, name: 'The OpenAI-compatible server', usageName: this.name, apiKey, endpoint: this.destination.endpoint },
            input, { max_tokens: outputTokens }, this.transport, this.recordUsage);
    }
}
