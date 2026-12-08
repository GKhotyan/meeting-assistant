import { ChatProvider } from '../chat-provider';
export class OpenAIProvider extends ChatProvider {
    readonly id = 'openai' as const;
    readonly name = 'OpenAI';
    protected readonly endpoint = 'https://api.openai.com/v1/chat/completions';
}
