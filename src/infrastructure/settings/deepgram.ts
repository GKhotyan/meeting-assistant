export { CredentialStore } from "../security/credential-store";
import { CredentialStore } from "../security/credential-store";
import { cleanKey } from "../security/api-key";
export { cleanKey } from "../security/api-key";
/** Credentials stay server-side and separate from recording preferences. */
export class DeepgramSettings {
    private store: CredentialStore;
    constructor(root: string) { this.store = new CredentialStore(root); }
    key(): string {
        const value = this.store.read().deepgram;
        return value === undefined || value === "" ? "" : cleanKey(value);
    }
    metadata() { return { configured: !!this.key() }; }
    private write(apiKey: string) {
        this.store.write({ ...this.store.read(), deepgram: apiKey });
        return this.metadata();
    }
    save(apiKey: unknown) { return this.write(cleanKey(apiKey)); }
    remove() { return this.write(""); }
}
export { checkDeepgram } from '../../providers/stt/deepgram/check';
