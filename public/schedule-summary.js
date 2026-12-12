const SummaryInstructions = (() => {
  const prompt = document.getElementById('schedule-prompt');
  const expanded = document.getElementById('expanded-summary-prompt');
  const dialog = document.getElementById('summary-prompt-dialog');
  const details = document.getElementById('schedule-summary');
  const expandButton = document.getElementById('schedule-prompt-expand');
  const exampleButton = document.getElementById('schedule-prompt-example');
  const feedback = document.getElementById('schedule-prompt-feedback');
  const providerSelect = document.getElementById('schedule-summary-provider');
  const modelField = document.getElementById('schedule-summary-model-field');
  const modelInput = document.getElementById('schedule-summary-model');
  const modelPreset = document.getElementById('schedule-summary-model-preset');
  const effortField = document.getElementById('schedule-summary-effort-field');
  const effortSelect = document.getElementById('schedule-summary-effort');
  const providerStatus = document.getElementById('schedule-ai-provider');
  const providerNames = { openai: 'OpenAI', zai: 'z.ai' };
  const effortNames = { default: 'Model default', low: 'Low', medium: 'Medium', high: 'High', max: 'Max' };
  let savedSelection = null;
  let aiSettings = null;
  let contextVersion = 0;
  let providerVersion = 0;
  let effortVersion = 0;
  let effortTimer;
  let exampleBusy = false;
  function update() {
    const instructions = prompt.value.trim() ? 'Custom instructions' : 'Default instructions';
    document.getElementById('schedule-summary-state').textContent = providerSelect.value ? 'Custom model · ' + instructions : instructions;
    document.getElementById('schedule-prompt-count').textContent = `${prompt.value.length.toLocaleString('en-US')} / 8,000 characters`;
  }
  function expandedCount() {
    document.getElementById('expanded-prompt-count').textContent = `${expanded.value.length.toLocaleString('en-US')} / 8,000 characters`;
  }
  function providerOptions(selected) {
    const options = [new Option('Use AI settings default', '')];
    for (const [provider, name] of Object.entries(providerNames)) options.push(new Option(name, provider));
    for (const [provider, data] of Object.entries(aiSettings?.providers || {})) {
      if (!Object.hasOwn(providerNames, provider)) options.push(new Option(data.name + ' · ' + data.model, provider));
    }
    if (selected && !options.some(option => option.value === selected))
      options.push(new Option('Saved model profile', selected));
    providerSelect.replaceChildren(...options);
    providerSelect.value = selected;
  }
  function renderProvider() {
    const provider = providerSelect.value;
    modelField.hidden = !Object.hasOwn(providerNames, provider);
    effortField.hidden = modelField.hidden;
    if (!modelField.hidden) {
      const suggestions = document.getElementById('ai-' + provider + '-models').options;
      modelPreset.replaceChildren(new Option('Custom model ID', ''),
        ...Array.from(suggestions, option => new Option(option.value, option.value)));
      syncModelPreset();
    }
    const effectiveProvider = provider || aiSettings?.provider;
    const settings = aiSettings?.providers?.[effectiveProvider];
    const name = providerNames[effectiveProvider] || settings?.name;
    if (!aiSettings || (!provider && !settings)) providerStatus.textContent = 'Uses the default from AI settings when no provider is selected.';
    else if (!provider) providerStatus.textContent = `AI settings default: ${name} · ${settings.model} · ${effortNames[settings.effort] || effortNames.default}${settings.configured ? '' : ' · API key not configured'}.`;
    else if (!settings) providerStatus.textContent = 'This model profile is unavailable. Choose another provider or use the AI settings default.';
    else if (!settings.configured) providerStatus.textContent = 'Save an API key in AI settings to generate summaries with this provider.';
    else providerStatus.textContent = '';
    update();
  }
  function effortOptions(efforts, selected, keepSelected) {
    const options = efforts.map(effort => new Option(effortNames[effort], effort));
    if (keepSelected && !efforts.includes(selected))
      options.push(new Option(effortNames[selected], selected));
    effortSelect.replaceChildren(...options);
    effortSelect.value = efforts.includes(selected) || keepSelected ? selected : 'default';
  }
  function refreshEfforts(wait = 0) {
    clearTimeout(effortTimer);
    const version = ++effortVersion;
    const provider = providerSelect.value, model = modelInput.value.trim();
    effortOptions(['default'], effortSelect.value, effortSelect.value !== 'default');
    if (!Object.hasOwn(providerNames, provider) || !model) return;
    effortTimer = setTimeout(async () => {
      try {
        const query = new URLSearchParams({ provider, model });
        const response = await fetch('/api/schedules/summary-model-efforts?' + query);
        if (!response.ok) return;
        const { efforts } = await response.json();
        if (version !== effortVersion) return;
        const selected = effortSelect.value;
        const saved = savedSelection?.provider === provider && savedSelection.model === model && savedSelection.effort === selected;
        effortOptions(efforts, selected, saved);
      } catch {
        // Keep the current value when capabilities cannot be loaded.
      }
    }, wait);
  }
  function reset(value = '', selection = null) {
    contextVersion++;
    providerVersion++;
    aiSettings = null;
    savedSelection = selection;
    providerOptions(selection?.provider || '');
    modelInput.value = selection?.model || '';
    effortOptions(['default'], selection?.effort ?? 'default', !!selection?.effort);
    refreshEfforts();
    prompt.value = value;
    feedback.textContent = '';
    details.open = !!value.trim() || !!selection;
    if (dialog.open) dialog.close();
    renderProvider();
    void refreshProvider();
  }
  async function refreshProvider() {
    if (!details.open) return;
    const version = ++providerVersion;
    providerStatus.textContent = 'Loading summary providers…';
    try {
      const response = await fetch('/api/settings/ai');
      if (!response.ok) throw new Error();
      const settings = await response.json();
      if (!settings.providers?.[settings.provider]) throw new Error();
      if (version !== providerVersion) return;
      aiSettings = settings;
      providerOptions(providerSelect.value);
      renderProvider();
    } catch {
      if (version === providerVersion) providerStatus.textContent = 'Could not load AI settings.';
    }
  }
  details.addEventListener('toggle', refreshProvider);
  providerSelect.addEventListener('change', () => {
    const provider = providerSelect.value;
    modelInput.value = provider === savedSelection?.provider
      ? savedSelection.model || '' : aiSettings?.providers?.[provider]?.model || '';
    const effort = provider === savedSelection?.provider ? savedSelection.effort : undefined;
    effortOptions(['default'], effort ?? 'default', !!effort);
    renderProvider();
    refreshEfforts();
  });
  function syncModelPreset() {
    const model = modelInput.value.trim();
    modelPreset.value = Array.from(modelPreset.options).some(option => option.value === model) ? model : '';
  }
  modelPreset.addEventListener('change', () => {
    if (modelPreset.value) {
      modelInput.value = modelPreset.value;
      refreshEfforts();
    } else {
      modelInput.focus();
      modelInput.select();
    }
  });
  modelInput.addEventListener('input', () => {
    syncModelPreset();
    refreshEfforts(200);
  });
  function payload() {
    const provider = providerSelect.value;
    const model = Object.hasOwn(providerNames, provider) ? modelInput.value.trim() : undefined;
    const effort = model === undefined ? 'default' : effortSelect.value;
    if (provider === (savedSelection?.provider || '') && model === savedSelection?.model &&
        effort === (savedSelection?.effort ?? 'default')) return {};
    return { summaryModel: provider ? { provider, ...(model === undefined ? {} : { model }),
      ...(effort === 'default' ? {} : { effort }) } : null };
  }
  prompt.addEventListener('input', update);
  exampleButton.addEventListener('click', async () => {
    if (exampleBusy) return;
    if (prompt.value.trim() && !window.confirm('Replace your current instructions with the example?')) return;
    const version = contextVersion;
    const original = prompt.value;
    exampleBusy = true;
    exampleButton.disabled = true;
    feedback.textContent = 'Loading example…';
    try {
      const response = await fetch('/api/summary-instructions');
      if (!response.ok) throw new Error();
      const value = await response.json();
      if (typeof value.defaultPrompt !== 'string') throw new Error();
      if (version !== contextVersion) return;
      if (prompt.value !== original) {
        feedback.textContent = 'Your instructions changed while the example loaded. Click Insert example to try again.';
        return;
      }
      prompt.value = value.defaultPrompt;
      update(); feedback.textContent = ''; prompt.focus();
    } catch {
      if (version === contextVersion) feedback.textContent = 'Could not load the example. Your instructions were kept. Try again.';
    } finally {
      exampleBusy = false;
      exampleButton.disabled = document.getElementById('save-schedule').disabled;
    }
  });
  expandButton.addEventListener('click', () => {
    expanded.value = prompt.value; expandedCount(); dialog.showModal(); expanded.focus();
  });
  expanded.addEventListener('input', expandedCount);
  document.getElementById('apply-summary-prompt').addEventListener('click', () => {
    prompt.value = expanded.value; update(); dialog.close();
  });
  document.getElementById('cancel-summary-prompt').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { expanded.value = ''; expandButton.focus(); });
  return { reset, refreshProvider, payload };
})();
