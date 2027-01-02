import { isAdjacent, type JiraDetection, type JiraTimeline } from './scenarios/jira-timeline';
import type { ImageAnalysis } from '../../plugin-sdk';
import { modelSettings } from './model-settings';
import { savedRequestPolicy } from './request-policy';
import { manifest } from './manifest';
import { scenarioStorageKey, skipStorageKey } from './scenario';
import { analysisFingerprint, isIssueKey, jiraIssueKeysScenario, readPartial } from './scenarios/jira-issue-keys';

/** Reads the keys from the selected saved partial timeline or the last completed report. */
export function createAiScreenIssueKeysV1(storage: { read(parts: string[]): unknown }) {
    const scoped = pluginStorage(storage);
    return {
        version: 1 as const,
        skippedForSummary(meetingId: string): boolean {
            return scoped.read(skipStorageKey(scenarioStorageKey(jiraIssueKeysScenario, meetingId))) === true;
        },
        read(meetingId: string): readonly string[] {
            const key = scenarioStorageKey(jiraIssueKeysScenario, meetingId);
            const report = scoped.read(key) as
                { checkpoint?: { id?: unknown }; result?: { detections?: unknown } } | undefined;
            let detections = report?.result?.detections;
            const checkpointId = report?.checkpoint?.id;
            if (typeof checkpointId === 'string') {
                try {
                    detections = readPartial({ id: checkpointId, key, storage: scoped })?.detections ?? detections;
                } catch {
                    // A damaged partial timeline must not hide a readable complete report.
                }
            }
            if (!Array.isArray(detections)) return [];
            return Object.freeze([...new Set(detections.map(item => item?.issueKey).filter(isIssueKey))]);
        },
    };
}

function pluginStorage(storage: { read(parts: string[]): unknown }) {
    return { read: (key: string) => storage.read(['plugins', manifest.id, key + '.json']) };
}

export function savedImageProvider(storage: { read(parts: string[]): unknown }) {
    return modelSettings({ storage: pluginStorage(storage) }).savedModel?.id;
}

export function imageAutomationSettings(storage: { read(parts: string[]): unknown }, imageAnalysis: ImageAnalysis) {
    const context = { storage: pluginStorage(storage), imageAnalysis };
    const { configuredModel } = modelSettings(context);
    if (!configuredModel) throw Error('Image model unavailable');
    const { automaticLimit, maxAttempts, retryPolicy } = savedRequestPolicy(context);
    return { provider: configuredModel.id, model: configuredModel.model, instructionsRevision: analysisFingerprint,
        ...(automaticLimit ? {} : { maxAttempts }), retryPolicy };
}

/** Only saved scenario output can attest to an issue on a particular frame. */
export function readAiScreenFramesV1(storage: { read(parts: string[]): unknown }, meetingId: string) {
    const scoped = pluginStorage(storage);
    const key = scenarioStorageKey(jiraIssueKeysScenario, meetingId);
    const saved = scoped.read(key) as {
        checkpoint?: { id: string; modelFingerprint: string };
        result?: { provider: string; model: string; screenshots: number; detections: JiraDetection[]; timeline?: JiraTimeline };
    } | undefined;
    const checkpoint = saved?.checkpoint;
    if (typeof checkpoint?.id === 'string' && checkpoint.id && typeof checkpoint.modelFingerprint === 'string' &&
        /^[a-f0-9]{64}$/.test(checkpoint.modelFingerprint)) {
        try {
            const partial = readPartial({ id: checkpoint.id, key, storage: scoped });
            if (partial) return checkedFrames(partial.detections, partial.processed, partial.total, checkpoint.modelFingerprint, partial.timeline);
        } catch { /* The last complete result is independent of the unfinished attempt. */ }
    }
    const result = saved?.result;
    if (!result || typeof result.provider !== 'string' || !result.provider ||
        typeof result.model !== 'string' || !result.model) return;
    return checkedFrames(result.detections, result.screenshots, result.screenshots, [result.provider, result.model], result.timeline);
}

function checkedFrames(detections: JiraDetection[], processed: number, total: number, model: string | string[], timeline?: JiraTimeline) {
    if (!Number.isSafeInteger(total) || total < 1 || !Array.isArray(detections)) return;
    const seen = new Set<number>();
    const frames: { issueKey: string; number: number; capturedAtMs?: number; fileId?: string }[] = [];
    for (const detection of detections) {
        if (!isIssueKey(detection?.issueKey) || !Array.isArray(detection.frames) || !detection.frames.length) return;
        for (const frame of detection.frames) {
            if (!frame) return;
            const { number, capturedAtMs, fileId } = frame;
            if (!Number.isSafeInteger(number) || number < 1 || number > processed || seen.has(number) ||
                (capturedAtMs !== undefined && (!Number.isSafeInteger(capturedAtMs) || capturedAtMs < 0)) ||
                (fileId !== undefined && (typeof fileId !== 'string' || !fileId || fileId.length > 128))) return;
            seen.add(number);
            frames.push({ issueKey: detection.issueKey, number, capturedAtMs, fileId });
        }
    }
    // Use the scenario's own cadence rule. A saved interval can also end at a
    // capture with no key. Only accept timing attached to a matching detection.
    const timings = new Map<number, { capturedAtMs: number }>();
    for (const { number, capturedAtMs } of frames) {
        if (capturedAtMs !== undefined) timings.set(number, { capturedAtMs });
    }
    const ends = new Map<string, number>();
    const offsets = new Map<string, number>();
    if (Array.isArray(timeline?.intervals)) for (const item of timeline.intervals) {
        if (!isIssueKey(item?.issueKey)) continue;
        const { issueKey, firstSeenUnixMs, lastSeenUnixMs, endCaptureUnixMs } = item;
        if (![firstSeenUnixMs, lastSeenUnixMs, endCaptureUnixMs].every(Number.isSafeInteger) ||
            firstSeenUnixMs < 0 || lastSeenUnixMs < firstSeenUnixMs) continue;
        if (item.endEstimated === true && isAdjacent({ capturedAtMs: lastSeenUnixMs }, { capturedAtMs: endCaptureUnixMs }))
            ends.set(issueKey + '/' + lastSeenUnixMs, endCaptureUnixMs);
        for (const [capture, offset] of [[firstSeenUnixMs, item.audioStartOffsetMs],
            [lastSeenUnixMs, item.audioLastSeenOffsetMs]] as const) {
            if (offset !== undefined && Number.isSafeInteger(offset) && offset >= 0 && offset <= capture)
                offsets.set(issueKey + '/' + capture, offset);
        }
    }
    const timed = frames.map(frame => {
        const { number, capturedAtMs, issueKey } = frame;
        if (capturedAtMs === undefined) return { ...frame, endCaptureMs: undefined, audioOffsetMs: undefined };
        const next = timings.get(number + 1);
        const id = issueKey + '/' + capturedAtMs;
        const endCaptureMs = isAdjacent({ capturedAtMs }, next) ? next.capturedAtMs : !next ? ends.get(id) : undefined;
        return { ...frame, endCaptureMs, audioOffsetMs: offsets.get(id) };
    });
    return { processed, total, frames: timed, model };
}
