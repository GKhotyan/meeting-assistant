import { ChatProvider } from '../chat-provider';
export class OpenAIProvider extends ChatProvider {
    readonly id = 'openai' as const;
    readonly name = 'OpenAI';
    readonly imageModels = ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-4o', 'gpt-4o-mini'];
    protected readonly endpoint = 'https://api.openai.com/v1/chat/completions';
    supportsJsonOutput(model: string) { return this.supportsImageInput(model); }
    supportsImageInput(model: string) {
        return /^(?:gpt-4o(?:-mini)?|gpt-4\.1(?:-mini|-nano)?|gpt-5(?:\.\d+)?(?:-mini|-nano)?)(?:-\d{4}-\d{2}-\d{2})?$/.test(model);
    }
}
