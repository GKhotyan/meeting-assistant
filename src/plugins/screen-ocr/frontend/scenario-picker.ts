import type { ScenarioMetadata } from '../scenarios/contract';

export function mountScenarioPicker(
  { element, signal }: { element: HTMLElement; signal: AbortSignal },
  scenarios: readonly ScenarioMetadata[],
  mountScenario?: (id: string, panel: HTMLElement) => (() => void) | undefined,
) {
  const content = document.createElement('div');
  const label = document.createElement('label');
  label.textContent = 'Scenario';
  const select = document.createElement('select');
  for (const scenario of scenarios) {
    const option = document.createElement('option');
    option.value = scenario.id;
    option.textContent = scenario.title;
    select.append(option);
  }
  label.append(select);

  const description = document.createElement('p');
  const status = document.createElement('p');
  const panel = document.createElement('div');
  let release: (() => void) | undefined;
  status.className = 'muted';
  const statusLabels = { 'not-available': 'Not available yet', available: 'Available' };
  const updateDetails = () => {
    const selected = scenarios.find(scenario => scenario.id === select.value);
    description.textContent = selected?.description ?? '';
    release?.();
    panel.replaceChildren();
    release = selected ? mountScenario?.(selected.id, panel) : undefined;
    status.textContent = selected && !release ? statusLabels[selected.availability] : '';
  };
  select.addEventListener('change', updateDetails, { signal });
  updateDetails();
  content.append(label, description, status, panel);
  element.append(content);
  return () => { release?.(); content.remove(); };
}
