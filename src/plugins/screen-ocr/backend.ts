import type { Plugin } from '../../plugin-sdk';
import { manifest } from './manifest';
import { jiraIssueTimeline } from './scenarios/jira-issue-timeline/metadata';
import { createJiraTimeline } from './scenarios/jira-issue-timeline/backend';

export function createScreenOcr(): Plugin {
    const timeline = createJiraTimeline();
    return {
        manifest,
        deactivate: timeline.stop,
        routes: [
            { path: jiraIssueTimeline.id, handle: timeline.status },
            { path: jiraIssueTimeline.id + '-run', method: 'POST', handle: timeline.start },
        ],
    };
}
