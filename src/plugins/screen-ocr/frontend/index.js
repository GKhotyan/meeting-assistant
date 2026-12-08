import { scenarioRegistry } from '../scenarios/registry';
import { mountScenarioPicker } from './scenario-picker';
import { jiraIssueTimeline } from '../scenarios/jira-issue-timeline/metadata';
import { mountJiraTimeline } from '../scenarios/jira-issue-timeline/frontend';

const renderers = { [jiraIssueTimeline.id]: mountJiraTimeline };

export function mount(context) {
  return mountScenarioPicker(context, scenarioRegistry, (id, element) => renderers[id]?.({ ...context, element }));
}
