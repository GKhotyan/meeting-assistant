import type { JiraCloudConnection } from '../../plugin-sdk';
import { CredentialStore } from '../security/credential-store';

function record(value: unknown): Record<string, unknown> {
    if (value === undefined) return {};
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw Error('Invalid plugin credential settings');
    return value as Record<string, unknown>;
}

export function jiraConnection(root: string) {
    const store = new CredentialStore(root);
    function readConnection(value: unknown): JiraCloudConnection | undefined {
        if (value === undefined) return;
        const { baseUrl, email, apiToken } = record(value);
        if (typeof baseUrl !== 'string' || typeof email !== 'string' || typeof apiToken !== 'string')
            throw Error('Invalid Jira connection settings');
        return { baseUrl, email, apiToken };
    }
    return {
        get: () => readConnection(record(store.read().pluginSecrets).jira),
        save(connection: JiraCloudConnection) {
            const data = store.read(), pluginSecrets = record(data.pluginSecrets);
            readConnection(pluginSecrets.jira);
            store.write({ ...data, pluginSecrets: { ...pluginSecrets, jira: connection } });
        },
    };
}
