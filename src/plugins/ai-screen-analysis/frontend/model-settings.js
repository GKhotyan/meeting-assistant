const endpoint = '/api/plugins/ai-screen-analysis/model';
const policyEndpoint = '/api/plugins/ai-screen-analysis/request-policy';

export function modelLabel({ name, model, endpoint }) {
  return [...new Set([name, model, endpoint].filter(Boolean))].join(' · ');
}

export async function mountSettings({ element, api, signal }) {
  let [settings, policy] = await Promise.all([api(endpoint, 'GET', undefined, signal),
    api(policyEndpoint, 'GET', undefined, signal)]);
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
    const choice = providerModels().find(entry => entry.model === model.value);
    description.textContent = choice?.endpoint ? 'Destination · ' + choice.endpoint :
      'This model runs manual and scheduled screenshot analysis. Manage the summary model in AI settings.';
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

  const policyForm = document.createElement('form');
  policyForm.className = 'settings-form';
  const budgetLabel = document.createElement('label');
  budgetLabel.textContent = 'Request budget';
  const budget = document.createElement('select');
  budget.add(new Option('Automatic, based on the number of screenshots', 'automatic'));
  budget.add(new Option('Fixed limit', 'fixed'));
  budgetLabel.append(budget);

  const limitLabel = document.createElement('label');
  limitLabel.textContent = 'Maximum network attempts per operation';
  const limit = document.createElement('input');
  limit.type = 'number';
  limit.required = true;
  limit.min = 1;
  limit.max = policy.maximumLimit;
  limit.step = 1;
  limitLabel.append(limit);

  const retryLabel = document.createElement('label');
  retryLabel.textContent = 'Automatic retries';
  const retry = document.createElement('select');
  retry.add(new Option('Off', 'none'));
  retry.add(new Option('Up to two on temporary errors or invalid model replies (60-second pause)', 'transient-errors'));
  retry.add(new Option('Up to two on HTTP 429 or timeouts (including HTTP 408 / 504)', 'rate-limits-and-timeouts'));
  retry.add(new Option('Up to two on HTTP 429 rate limits', 'rate-limits'));
  retry.add(new Option('Up to two on timeout or HTTP 408 / 504', 'timeouts'));
  retryLabel.append(retry);

  const help = document.createElement('p');
  help.className = 'muted';
  help.textContent = 'The budget includes retries and applies to manual and scheduled analysis. A timeout can leave the outcome unknown.';
  const savePolicy = document.createElement('button');
  savePolicy.type = 'submit';
  savePolicy.textContent = 'Save request policy';
  const policyFeedback = document.createElement('p');
  policyFeedback.setAttribute('role', 'status');
  policyForm.append(budgetLabel, limitLabel, retryLabel, help, savePolicy, policyFeedback);
  element.append(policyForm);

  let savingPolicy = false;
  function showPolicy() {
    budget.value = policy.automaticLimit ? 'automatic' : 'fixed';
    limit.value = policy.maxAttempts;
    retry.value = policy.retryPolicy;
    updatePolicyControls();
  }

  function updatePolicyControls() {
    const automatic = budget.value === 'automatic';
    limitLabel.hidden = automatic;
    budget.disabled = retry.disabled = savingPolicy;
    limit.disabled = savingPolicy || automatic;
    savePolicy.disabled = savingPolicy || (!automatic && !limit.validity.valid) ||
      (automatic === Boolean(policy.automaticLimit) && (automatic || limit.valueAsNumber === policy.maxAttempts) &&
        retry.value === policy.retryPolicy);
  }

  budget.addEventListener('change', updatePolicyControls, { signal });
  limit.addEventListener('input', updatePolicyControls, { signal });
  retry.addEventListener('change', updatePolicyControls, { signal });
  policyForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (signal.aborted || savePolicy.disabled) return;
    const input = budget.value === 'automatic'
      ? { maxAttempts: policy.maxAttempts, automaticLimit: true, retryPolicy: retry.value }
      : { maxAttempts: limit.valueAsNumber, retryPolicy: retry.value };
    savingPolicy = true;
    updatePolicyControls();
    try {
      policy = await api(policyEndpoint, 'PUT', input, signal);
      if (signal.aborted) return;
      showPolicy();
      policyFeedback.className = 'muted';
      policyFeedback.textContent = 'Request policy saved.';
    } catch (error) {
      if (signal.aborted) return;
      policyFeedback.className = 'error';
      policyFeedback.textContent = error.message;
    } finally {
      savingPolicy = false;
      if (!signal.aborted) updatePolicyControls();
    }
  }, { signal });
  showPolicy();
}
