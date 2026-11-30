import { AppError } from '../../core/meetings/types';
import { cleanKey } from '../../infrastructure/security/api-key';
type AIProvider = 'openai' | 'zai';
const names = { openai: 'OpenAI', zai: 'z.ai' };
const endpoints = { openai: 'https://api.openai.com/v1/models', zai: 'https://api.z.ai/api/paas/v4/models' };
export async function checkAI(provider: AIProvider, apiKey: string, transport: typeof fetch = fetch) {
    if (provider !== 'openai' && provider !== 'zai')
        throw new AppError(400, 'Choose OpenAI or z.ai.');
    const key = cleanKey(apiKey), name = names[provider];
    try {
        const response = await transport(endpoints[provider], { method: 'GET', headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10000) });
        if (!response.ok) {
            await response.body?.cancel();
            const messages: Record<number, string> = { 401: `${name} did not accept the API key.`, 403: `${name} denied access. Check the key permissions.`, 429: `${name} request limit reached. Try again later.` };
            return { valid: false, message: messages[response.status] || `${name} is unavailable. Try again later.` };
        }
        const reader = response.body?.getReader();
        if (!reader)
            throw Error();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
            while (true) {
                const chunk = await reader.read();
                if (chunk.done)
                    break;
                bytes += chunk.value.length;
                if (bytes > 1048576)
                    throw Error();
                chunks.push(chunk.value);
            }
        }
        finally {
            await reader.cancel();
        }
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!result || !Array.isArray(result.data) || !result.data.every((item: unknown) => item && typeof item === 'object' && typeof (item as {
            id?: unknown;
        }).id === 'string'))
            throw Error();
        return { valid: true, message: 'Connection verified. Model generation permissions, model capabilities and balance have not been checked.' };
    }
    catch {
        return { valid: false, message: `Could not verify the ${name} connection. Check your key and network, then try again.` };
    }
}
