import type { ImageAnalysis } from '../../plugin-sdk';
import { modelSettings } from './model-settings';
import { requestPreview } from './request-policy';
import { manifest } from './manifest';
import { scenarioStorageKey } from './scenario';
import { analysisFingerprint, isIssueKey, jiraIssueKeysScenario } from './scenarios/jira-issue-keys';

/** Reads the keys from the last successful analysis, even after a failed rerun. */
export function createAiScreenIssueKeysV1(storage: { read(parts: string[]): unknown }) {
    return {
        version: 1 as const,
        read(meetingId: string): readonly string[] {
            const key = scenarioStorageKey(jiraIssueKeysScenario, meetingId);
            const report = storage.read(['plugins', manifest.id, key + '.json']) as
                { result?: { detections?: unknown } } | undefined;
            const detections = report?.result?.detections;
            if (!Array.isArray(detections)) return [];
            return Object.freeze([...new Set(detections.map(item => item?.issueKey).filter(isIssueKey))]);
        },
    };
}

function settingsStorage(storage: { read(parts: string[]): unknown }) {
    return { read: (key: string) => storage.read(['plugins', manifest.id, key + '.json']) };
}

export function savedImageProvider(storage: { read(parts: string[]): unknown }) {
    return modelSettings({ storage: settingsStorage(storage) }).savedModel?.id;
}

export function imageAutomationSettings(storage: { read(parts: string[]): unknown }, imageAnalysis: ImageAnalysis) {
    const context = { storage: settingsStorage(storage), imageAnalysis };
    const { configuredModel } = modelSettings(context);
    if (!configuredModel) throw Error('Image model unavailable');
    const { maxAttempts, retryPolicy } = requestPreview(context, 0);
    return { provider: configuredModel.id, model: configuredModel.model, instructionsRevision: analysisFingerprint,
        maxAttempts, retryPolicy };
}
