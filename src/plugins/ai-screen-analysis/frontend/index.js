import { jiraIssueKeys } from './jira-issue-keys';
export { mountSettings } from './model-settings';

const scenarios = [jiraIssueKeys];

export function mount(context) {
  const { element, signal } = context;
  const content = document.createElement('div');
  const field = document.createElement('label');
  field.textContent = 'Scenario';
  const picker = document.createElement('select');
  for (const scenario of scenarios) picker.add(new Option(scenario.title, scenario.id));
  field.append(picker);

  const description = document.createElement('p');
  const panel = document.createElement('div');
  let release;
  function showScenario() {
    release?.();
    panel.replaceChildren();
    const selected = scenarios.find(scenario => scenario.id === picker.value);
    description.textContent = selected.description;
    release = selected.mount({ ...context, element: panel });
  }
  picker.addEventListener('change', showScenario, { signal });
  content.append(field, description, panel);
  element.append(content);
  showScenario();
  return () => { release?.(); content.remove(); };
}
