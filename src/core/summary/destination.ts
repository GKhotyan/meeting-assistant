import { createHmac, randomBytes } from 'node:crypto';
import type { LLMProvider } from '../../providers/llm/types';

// Ephemeral and separate from durable provenance. Never publish a plain hash of credentials.
const key = randomBytes(32);
export function llmForm(provider: LLMProvider, model: string, effort: string, apiKey: string | undefined, source: unknown) {
    const destination = { provider: provider.id, name: provider.name, endpoint: provider.destination?.endpoint, model, effort };
    const formVersion = createHmac('sha256', key).update(JSON.stringify([
        destination, provider.destination?.revision, provider.credentialVersion, apiKey, source,
    ])).digest('hex');
    return { destination, formVersion };
}
