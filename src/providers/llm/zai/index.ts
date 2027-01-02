import { ChatProvider } from '../chat-provider';
export class ZaiProvider extends ChatProvider {
    readonly id = 'zai' as const;
    readonly name = 'z.ai';
    readonly imageModels = ['glm-4.6v-flash', 'glm-4.6v-flashx', 'glm-5.3-flash', 'glm-5.4'];
    protected readonly endpoint = 'https://api.z.ai/api/paas/v4/chat/completions';
    supportsJsonOutput(model: string) { return !this.describe(model, 'default').contextFallback || this.supportsImageJsonOutput(model); }
    supportsImageInput(model: string) {
        return /^(?:glm-4\.6v(?:-flashx?)?|glm-5\.3-flashx?|glm-5\.4)$/.test(model);
    }
    supportsImageJsonOutput(model: string) {
        return /^(?:glm-5\.3-flashx?|glm-5\.4)$/.test(model);
    }
}
