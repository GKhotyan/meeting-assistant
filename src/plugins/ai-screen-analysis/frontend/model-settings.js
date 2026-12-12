const endpoint = '/api/plugins/ai-screen-analysis/model';

export function modelLabel({ name, model }) {
  return name === model ? name : name + ' · ' + model;
}

export async function mountSettings({ element, api, signal }) {
  let settings = await api(endpoint, 'GET', undefined, signal);
  if (signal.aborted) return;

  const form = document.createElement('form');
  form.className = 'settings-form';
  const providerLabel = document.createElement('label');
  providerLabel.textContent = 'Provider';
  const provider = document.createElement('select');
  providerLabel.append(provider);
  const modelField = document.createElement('label');
  modelField.textContent = 'Model';
  const model = document.createElement('select');
  modelField.append(model);
  const description = document.createElement('p');
  description.className = 'muted';
  description.textContent = 'This model runs manual and scheduled screenshot analysis. Manage the summary model in AI settings.';
  const save = document.createElement('button');
  save.type = 'submit';
  save.textContent = 'Save model';
  const feedback = document.createElement('p');
  feedback.className = 'muted';
  feedback.setAttribute('role', 'status');
  form.append(providerLabel, modelField, description, save, feedback);
  element.append(form);

  let saving = false;
  const providerModels = () => settings.models.filter(entry => entry.id === provider.value);
  function updateControls() {
    provider.disabled = saving || !settings.models.length;
    model.disabled = saving || !providerModels().length;
    save.disabled = saving || !model.value ||
      (provider.value === settings.configuredModel?.id && model.value === settings.configuredModel.model);
  }

  function showChoices(select, title, options, value) {
    const placeholder = new Option(title, '');
    placeholder.disabled = true;
    select.replaceChildren(placeholder, ...options);
    select.value = [...select.options].some(option => option.value === value) ? value : '';
  }

  function showModels(selected = '') {
    showChoices(model, 'Choose a vision model', providerModels().map(entry =>
      new Option(entry.name === 'z.ai' ? entry.model.toUpperCase() : entry.model, entry.model)), selected);
    updateControls();
  }

  function showSettings() {
    const providers = new Map(settings.models.map(entry => [entry.id, entry.name]));
    showChoices(provider, 'Choose a provider', Array.from(providers, ([id, name]) => new Option(name, id)), settings.savedModel?.id ?? '');
    showModels(settings.configuredModel?.model);
    if (settings.savedModel && !settings.configuredModel) {
      feedback.textContent = providerModels().some(entry => entry.model === settings.savedModel.model)
        ? 'Choose and save the vision model again to confirm its connection.'
        : 'The saved model ' + settings.savedModel.model + ' is unavailable. Choose an available model in this list.';
    } else if (!settings.models.length) {
      feedback.textContent = 'Add a vision-capable model in AI settings to make it available here.';
    }
  }

  provider.addEventListener('change', () => showModels(), { signal });
  model.addEventListener('change', updateControls, { signal });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (signal.aborted || save.disabled) return;
    const choice = providerModels().find(entry => entry.model === model.value);
    if (!choice) return;
    saving = true;
    feedback.className = 'muted';
    feedback.textContent = 'Saving vision model…';
    updateControls();
    try {
      settings = await api(endpoint, 'PUT', { provider: choice.id, selection: choice.selection }, signal);
      if (signal.aborted) return;
      showSettings();
      feedback.textContent = 'Vision model saved.';
    } catch (error) {
      if (!signal.aborted) {
        feedback.className = 'error';
        feedback.textContent = error.message;
      }
    } finally {
      saving = false;
      if (!signal.aborted) updateControls();
    }
  }, { signal });
  showSettings();
}
