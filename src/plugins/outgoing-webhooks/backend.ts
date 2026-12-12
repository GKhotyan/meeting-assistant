import { createHash, randomUUID } from 'node:crypto';
import { PluginRouteConflict, type MeetingPluginRoute, type Plugin, type PluginContext } from '../../plugin-sdk';
import { defaultMapping, fields, meetingKey, parseMapping, payload } from './profile';

import { confirmationPattern, readConfirmation, recordDelivery } from './delivery';

type Access = NonNullable<PluginContext['outgoingWebhooks']>;

const manifest: Plugin['manifest'] = {
    id: 'outgoing-webhooks',
    name: 'Outgoing Webhooks',
    version: '1.0.0',
    description: 'Send a saved meeting summary to n8n on demand.',
    enabledByDefault: false,
    pluginApiVersion: 1,
    capabilities: ['outgoing-webhooks:send'],
    uiContributions: [
        { type: 'settings', id: 'connection', title: 'Webhook connection' },
        { type: 'meeting-tab', id: 'delivery', title: 'Webhook', requiresMeetingData: true, showWhenUnavailable: true },
    ],
};

function urlFor(input: unknown): string | undefined {
    if (typeof input !== 'string' || input.length > 2048) return;
    try {
        const url = new URL(input);
        // Same HTTP(S) and credential checks as the local Whisper connection, with webhook paths allowed.
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.href.includes('#'))
            return url.href;
    } catch { /* Invalid URL. */ }
}

function tokenFor(input: unknown): string | undefined {
    return typeof input === 'string' && /^[\x21-\x7e]{1,4096}$/.test(input) ? input : undefined;
}

function read(access: Access) {
    const config = access.connection.get();
    if (!config) return;
    const url = urlFor(config.url), token = tokenFor(config.token), mapping = parseMapping(config.mapping);
    if (!url || !token || !mapping) throw Error('Invalid saved webhook connection');
    return { url, token, mapping };
}

function metadata(config?: ReturnType<typeof read>) {
    return { url: config?.url ?? '', hasToken: Boolean(config), mapping: config?.mapping ?? defaultMapping, fields };
}

const unconfirmedMessage = 'Could not confirm delivery. The previous request may have started the n8n workflow.';
const retryMessage = 'Confirm the risk of duplicate publication for the current summary and recipient before sending again.';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function currentDelivery(context: PluginContext, meetingId: string) {
    const access = context.outgoingWebhooks!;
    const config = read(access);
    if (!config) return { message: 'Save a webhook connection first.' };
    const summary = access.savedSummary(meetingId);
    if (typeof summary?.text !== 'string') return { message: 'This meeting has no saved summary.' };
    // Current and legacy saved results have no common revision ID.
    const version = hash(JSON.stringify(summary));
    return {
        config, text: summary.text, model: typeof summary.model === 'string' && summary.model.trim() ? summary.model : null,
        lock: meetingId + ':' + version,
        storageKey: 'delivery-' + hash(JSON.stringify([meetingId, version, config.url])),
    };
}

function retryConfirmation(input: unknown): string {
    if (input && typeof input === 'object' && Object.keys(input).length === 2) {
        const { confirmRetry, confirmation } = input as Record<string, unknown>;
        if (confirmRetry === true && typeof confirmation === 'string' && confirmationPattern.test(confirmation))
            return confirmation;
    }
    throw new PluginRouteConflict(retryMessage);
}

// Only clear a first attempt on an explicit rejection. Gateways and redirects
// cannot establish whether a workflow already started.
const rejected = new Set([400, 401, 403, 404, 405, 406, 410, 411, 413, 414, 415, 422, 429]);

function createDelivery(onActivity?: (id: string, busy: boolean) => void) {
    const inFlight = new Set<string>();
    const unconfirmed = () => ({ sent: false, status: 'unconfirmed', message: unconfirmedMessage });

    async function send(context: PluginContext, meetingId: string, signal: AbortSignal, confirmation?: string) {
        const delivery = currentDelivery(context, meetingId);
        if (!delivery.config) {
            if (confirmation !== undefined) throw new PluginRouteConflict(retryMessage);
            return { sent: false, message: delivery.message };
        }
        const { config, lock, storageKey } = delivery;
        if (inFlight.has(lock)) throw new PluginRouteConflict('This summary version is already being sent.');
        const previous = readConfirmation(context.storage, storageKey);
        if (previous !== undefined && confirmation === undefined)
            throw new PluginRouteConflict(unconfirmedMessage + ' Use Send again to confirm the risk of duplicate publication.');
        if (confirmation !== previous)
            throw new PluginRouteConflict(retryMessage);

        const meeting = context.meetings.get(meetingId)!;
        let key = '';
        try {
            if (config.mapping.some(row => row.field === 'meeting_key'))
                key = meetingKey(meeting.meetingName, meeting.createdAt);
        } catch {
            return { sent: false, message: 'The meeting name or creation date cannot be used to build a meeting key.' };
        }
        const body = JSON.stringify(payload(config.mapping, {
            meeting_key: key, meeting_name: meeting.meetingName, created_at: meeting.createdAt, summary: delivery.text,
            model: delivery.model,
        }));

        signal.throwIfAborted();
        inFlight.add(lock);
        onActivity?.(meetingId, true);
        try {
            // Persist before the POST. A stopped process cannot determine whether n8n received it.
            recordDelivery(context.storage, storageKey, randomUUID());
            let response: Response;
            try {
                response = await fetch(config.url, {
                    method: 'POST', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
                    headers: { 'Content-Type': 'application/json', 'X-API-Key': config.token },
                    body,
                });
            } catch {
                return unconfirmed();
            }
            void response.body?.cancel().catch(() => {});
            // Even a definite rejection cannot resolve an earlier uncertain attempt.
            if (!response.ok && (previous !== undefined || !rejected.has(response.status)))
                return { ...unconfirmed(), message: 'Webhook returned HTTP ' + response.status + '. ' + unconfirmedMessage };
            try {
                recordDelivery(context.storage, storageKey);
            } catch {
                return unconfirmed();
            }
            return response.ok ? { sent: true, message: 'Summary sent to n8n.' } :
                { sent: false, message: 'Webhook returned HTTP ' + response.status + '.' };
        } finally {
            inFlight.delete(lock);
            onActivity?.(meetingId, false);
        }
    }

    const routes: MeetingPluginRoute[] = [
        {
            path: 'status',
            handle(context, meetingId) {
                const delivery = currentDelivery(context, meetingId);
                if (!delivery.config) return { status: 'unavailable', message: delivery.message };
                if (inFlight.has(delivery.lock)) return { status: 'sending' };
                const confirmation = readConfirmation(context.storage, delivery.storageKey);
                return confirmation ? { status: 'unconfirmed', confirmation, message: unconfirmedMessage } :
                    { status: 'ready' };
            },
        },
        { path: 'send', method: 'POST', timeoutMs: 16000, handle: (context, meetingId, signal) => send(context, meetingId, signal) },
        {
            path: 'send-again', method: 'POST', acceptsInput: true, timeoutMs: 16000,
            handle: (context, meetingId, signal, input) => send(context, meetingId, signal, retryConfirmation(input)),
        },
    ];
    return { send, routes };
}

export function createOutgoingWebhooks(onActivity?: (id: string, busy: boolean) => void): Plugin {
    const delivery = createDelivery(onActivity);
    return {
        manifest,
        automationSteps: [{
            id: 'send', title: 'Send summary to n8n', timeoutMs: 16000,
            async run(context, meetingId, _, signal) {
                const result = await delivery.send(context, meetingId, signal);
                if (!result.sent) throw new PluginRouteConflict(result.message);
                return [];
            },
        }],
        meetingTabAvailable(context, meetingId) {
            return typeof context.outgoingWebhooks?.savedSummary(meetingId)?.text === 'string';
        },
        routes: [
            {
                scope: 'settings', path: 'connection', method: 'GET',
                handle: context => metadata(read(context.outgoingWebhooks!)),
            },
            {
                scope: 'settings', path: 'connection', method: 'PUT',
                handle(context, input) {
                    const access = context.outgoingWebhooks!;
                    const previous = read(access);
                    const values = input as Record<string, unknown>;
                    const url = urlFor(values.url), mapping = parseMapping(values.mapping);
                    if (!url || !mapping)
                        return { valid: false, message: 'Enter an HTTP(S) webhook URL and unique JSON keys.' };
                    const token = values.token === '' && url === previous?.url ? previous.token : tokenFor(values.token);
                    if (!token)
                        return { valid: false, message: 'Enter an X-API-Key token for this webhook URL.' };
                    const config = { url, token, mapping };
                    access.connection.save(config);
                    return { valid: true, ...metadata(config) };
                },
            },
            ...delivery.routes,
        ],
    };
}
