import type { EventSink, PluginEvent } from '../../plugin-sdk/events';
/** Local best-effort notifications. Durable state is the source of truth; no replay. */
export class DomainEvents implements EventSink {
    private subscribers = new Set<EventSink>();
    subscribe(sink: EventSink) { this.subscribers.add(sink); return () => { this.subscribers.delete(sink); }; }
    async dispatch(event: PluginEvent) { for (const sink of this.subscribers) {
        try {
            await sink.dispatch(structuredClone(event));
        }
        catch { /* Observers cannot fail domain operations. */ }
    } }
}
