import { PluginRouteConflict, type Plugin } from '../../plugin-sdk';
import { manifest } from './manifest';
import { jiraIssueTimeline } from './scenarios/jira-issue-timeline/metadata';
import { scenarioRegistry } from './scenarios/registry';
import { createJiraTimeline } from './scenarios/jira-issue-timeline/backend';

export function createScreenOcr(onActivity?: (id: string, busy: boolean) => void): Plugin {
    const timeline = createJiraTimeline(onActivity);
    const runners = new Map([[jiraIssueTimeline.id as string, timeline.automate]]);
    return {
        manifest,
        deactivate: timeline.stop,
        beforeSummaryGeneration(meetingId, context, signal) {
            signal.throwIfAborted();
            return timeline.summaryContext(context, meetingId);
        },
        automationSteps: [{
            id: 'analyze', title: 'Screen OCR', timeoutMs: 3605000,
            choices: scenarioRegistry.filter(scenario => scenario.availability === 'available' && runners.has(scenario.id))
                .map(({ id, title }) => ({ id, title })),
            run(context, meetingId, choice, signal) {
                const run = choice && runners.get(choice);
                if (!run) throw new PluginRouteConflict('The Screen OCR scenario is unavailable.');
                return run(context, meetingId, signal);
            },
        }],
        routes: [
            { path: jiraIssueTimeline.id, handle: timeline.status },
            { path: jiraIssueTimeline.id + '-run', method: 'POST', handle: timeline.start },
        ],
    };
}
