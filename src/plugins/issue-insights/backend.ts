import type { Plugin } from '../../plugin-sdk';
import { manifest } from './manifest';

export interface InsightsLifecycle {
    activate(signal: AbortSignal): Promise<void>;
    deactivate(): Promise<void>;
}

export function createIssueInsights(lifecycle?: InsightsLifecycle): Plugin {
    return {
        manifest,
        activate(_, signal) {
            if (!lifecycle) throw Error('Issue Insights is unavailable.');
            return lifecycle.activate(signal);
        },
        deactivate: () => lifecycle?.deactivate(),
    };
}
