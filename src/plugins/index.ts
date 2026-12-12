import { transcriptStatistics } from './transcript-statistics/backend';
import { createScreenOcr } from './screen-ocr/backend';
import { createAiScreenAnalysis } from './ai-screen-analysis/backend';

import { createJira } from './jira/backend';

import { createOutgoingWebhooks } from './outgoing-webhooks/backend';

export const createBuiltInPlugins = (jiraFetch?: typeof fetch, onScreenshotActivity?: (id: string, busy: boolean) => void) => [
    transcriptStatistics, createScreenOcr(onScreenshotActivity), createAiScreenAnalysis(onScreenshotActivity), createJira(jiraFetch), createOutgoingWebhooks(),
];
