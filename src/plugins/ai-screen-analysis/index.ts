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
