import type { PluginContext } from '../../plugin-sdk';
import { CredentialStore } from '../security/credential-store';

type Connection = NonNullable<PluginContext['outgoingWebhooks']>['connection'];

function record(value: unknown): Record<string, unknown> {
    if (value === undefined) return {};
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw Error('Invalid plugin credential settings');
    return value as Record<string, unknown>;
}

function readConnection(value: unknown): ReturnType<Connection['get']> {
    if (value === undefined) return;
    const { url, token, mapping } = record(value);
    if (typeof url !== 'string' || typeof token !== 'string' || !Array.isArray(mapping))
        throw Error('Invalid webhook connection settings');
    return { url, token, mapping };
}

export function webhookConnection(root: string): Connection {
    const store = new CredentialStore(root);
    return {
        get: () => readConnection(record(store.read().pluginSecrets)['outgoing-webhooks']),
        save(connection) {
            const data = store.read(), pluginSecrets = record(data.pluginSecrets);
            readConnection(pluginSecrets['outgoing-webhooks']);
            store.write({ ...data, pluginSecrets: { ...pluginSecrets, 'outgoing-webhooks': connection } });
        },
    };
}
