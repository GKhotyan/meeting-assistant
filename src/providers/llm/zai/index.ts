import { ChatProvider } from '../chat-provider';
export class ZaiProvider extends ChatProvider {
    readonly id = 'zai' as const;
    readonly name = 'z.ai';
    protected readonly endpoint = 'https://api.z.ai/api/paas/v4/chat/completions';
}
