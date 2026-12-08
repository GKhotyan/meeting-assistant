import { PluginRouteConflict, type PluginContext } from '../../plugin-sdk';

type Storage = PluginContext['storage'];

export const confirmationPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function readConfirmation(storage: Storage, key: string): string | undefined {
    try {
        const state = storage.read(key);
        if (state === undefined) return;
        if (state && typeof state === 'object' && !Array.isArray(state)) {
            const { schemaVersion, status, confirmation } = state as Record<string, unknown>;
            if (schemaVersion === 1 && status === 'ready' && confirmation === undefined) return;
            if (schemaVersion === 1 && status === 'unconfirmed' &&
                typeof confirmation === 'string' && confirmationPattern.test(confirmation))
                return confirmation;
        }
    } catch { /* Treat unreadable storage like an invalid delivery record. */ }
    throw new PluginRouteConflict('Cannot verify the previous webhook delivery. Check the plugin delivery storage before sending.');
}

export function recordDelivery(storage: Storage, key: string, confirmation?: string) {
    try {
        storage.write(key, confirmation === undefined ? { schemaVersion: 1, status: 'ready' } :
            { schemaVersion: 1, status: 'unconfirmed', confirmation });
    } catch {
        throw new PluginRouteConflict('Cannot save webhook delivery status. Check the plugin delivery storage before sending.');
    }
}
