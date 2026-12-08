import { transcriptStatistics } from './transcript-statistics/backend';
import { createScreenOcr } from './screen-ocr/backend';

import { createJira } from './jira/backend';

import { createOutgoingWebhooks } from './outgoing-webhooks/backend';

export const createBuiltInPlugins = (jiraFetch?: typeof fetch, onScreenOcrActivity?: (id: string, busy: boolean) => void) => [transcriptStatistics, createScreenOcr(onScreenOcrActivity), createJira(jiraFetch), createOutgoingWebhooks()];
