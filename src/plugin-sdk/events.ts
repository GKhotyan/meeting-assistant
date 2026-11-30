export type PluginEventType = 'meeting.created' | 'meeting.started' | 'meeting.completed' | 'transcript.completed' | 'summary.generated';
export interface PluginEvent {
    type: PluginEventType;
    meetingId: string;
    occurredAt: string;
}
/** Best-effort, in-process delivery after persistence. No replay or delivery guarantee. */
export interface EventSink {
    dispatch(event: PluginEvent): Promise<void>;
}
