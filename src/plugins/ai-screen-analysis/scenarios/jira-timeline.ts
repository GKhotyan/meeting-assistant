import type { ReadyScreenshot } from '../../../plugin-sdk';

export interface CaptureTiming {
    capturedAtMs: number;
    audioOffsetMs?: number;
}

export interface JiraDetection {
    issueKey: string;
    frames: { number: number; capturedAtMs?: number; fileId?: string }[];
}

interface IssueInterval {
    issueKey: string;
    firstSeenUnixMs: number;
    lastSeenUnixMs: number;
    endCaptureUnixMs: number;
    endEstimated: boolean;
    audioStartOffsetMs?: number;
    audioLastSeenOffsetMs?: number;
    audioEndOffsetMs?: number;
}

export interface JiraTimeline {
    firstCaptureUnixMs?: number;
    intervals: IssueInterval[];
}

// Captures are nominally 15 seconds apart, plus screenshot capture and write time.
const maxGapMs = 25000;
const captureName = /^screenshot-(\d+)-(\d{13})\.(?:jpg|jpeg|png|webp)$/i;
const isTime = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;

export function hasOriginalCaptureSequence(frames: readonly ReadyScreenshot[], count: number) {
    return frames.length === count && frames.every((frame, i) => Number(captureName.exec(frame.name)?.[1]) === i);
}

export function captureTiming(frame: ReadyScreenshot): CaptureTiming | undefined {
    try {
        const sidecar = frame.readSidecar();
        const metadata = sidecar && JSON.parse(sidecar);
        if (isTime(metadata?.capturedAtMs)) {
            return {
                capturedAtMs: metadata.capturedAtMs,
                ...(isTime(metadata.audioOffsetMs) && { audioOffsetMs: metadata.audioOffsetMs }),
            };
        }
    } catch { /* Older recordings can still have a timestamp in the filename. */ }
    const timestamp = captureName.exec(frame.name)?.[2];
    if (timestamp !== undefined) return { capturedAtMs: Number(timestamp) };
}

export function isAdjacent(last: CaptureTiming, next: CaptureTiming | undefined): next is CaptureTiming {
    if (!next) return false;
    const gap = next.capturedAtMs - last.capturedAtMs;
    return gap > 0 && gap <= maxGapMs;
}

export function buildJiraTimeline(
    detections: readonly JiraDetection[],
    timings: Map<number, CaptureTiming>,
): JiraTimeline {
    const intervals: IssueInterval[] = [];
    for (const { issueKey, frames } of detections) {
        let run: { first: CaptureTiming; last: CaptureTiming; lastNumber: number } | undefined;
        function finish() {
            if (!run) return;
            const next = timings.get(run.lastNumber + 1);
            const endEstimated = isAdjacent(run.last, next);
            const end = endEstimated ? next : run.last;
            intervals.push({
                issueKey, firstSeenUnixMs: run.first.capturedAtMs, lastSeenUnixMs: run.last.capturedAtMs,
                endCaptureUnixMs: end.capturedAtMs, endEstimated,
                ...(run.first.audioOffsetMs !== undefined && { audioStartOffsetMs: run.first.audioOffsetMs }),
                ...(run.last.audioOffsetMs !== undefined && { audioLastSeenOffsetMs: run.last.audioOffsetMs }),
                ...(end.audioOffsetMs !== undefined && { audioEndOffsetMs: end.audioOffsetMs }),
            });
        }
        for (const frame of frames) {
            const timing = timings.get(frame.number);
            if (!timing) continue;
            if (!run || frame.number !== run.lastNumber + 1 || !isAdjacent(run.last, timing)) {
                finish();
                run = { first: timing, last: timing, lastNumber: frame.number };
            } else {
                run.last = timing;
                run.lastNumber = frame.number;
            }
        }
        finish();
    }
    return {
        firstCaptureUnixMs: timings.get(1)?.capturedAtMs,
        intervals: intervals.sort((a, b) => a.firstSeenUnixMs - b.firstSeenUnixMs || a.issueKey.localeCompare(b.issueKey)),
    };
}

/** Reconstruct timing for old reports without rewriting them or rerunning the model. */
export function legacyJiraTimeline(report: { screenshots: number; detections: JiraDetection[] }, frames: readonly ReadyScreenshot[]) {
    const saved = new Map<number, CaptureTiming>();
    for (const detection of report.detections) {
        for (const frame of detection.frames) {
            if (isTime(frame.capturedAtMs)) saved.set(frame.number, { capturedAtMs: frame.capturedAtMs });
        }
    }
    if (frames.length === report.screenshots && (saved.size || hasOriginalCaptureSequence(frames, report.screenshots))) {
        const current = new Map<number, CaptureTiming>();
        frames.forEach((frame, i) => {
            const timing = captureTiming(frame);
            if (timing) current.set(i + 1, timing);
        });
        // Match saved timestamps when available. Otherwise require the original numbered sequence.
        if ([...saved].every(([number, timing]) => current.get(number)?.capturedAtMs === timing.capturedAtMs))
            return buildJiraTimeline(report.detections, current);
    }
    return buildJiraTimeline(report.detections, saved);
}
