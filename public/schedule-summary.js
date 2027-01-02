// Shared by both schedule rows and the one-run summary editor.
function modelPicker(root, title, catalog, initial, change, schedule = false) {
  const prefix = root.id.replace('-picker', '');
  root.innerHTML = `
    <strong></strong>
    <div class="model-row">
      <label>Provider<select id="${prefix}-provider"></select></label>
      <label>Model<select id="${prefix}-model-preset"></select></label>
      <label>Custom model ID<input id="${prefix}-model" maxlength="128" autocomplete="off" spellcheck="false"></label>
      <label>Reasoning effort<select id="${prefix}-effort"></select></label>
    </div>
    <p role="status" class="muted"></p>`;
  root.querySelector('strong').textContent = title;
  const [provider, preset, model, effort] = root.querySelectorAll('select,input');
  const info = root.querySelector('p');
  let revision = 0, timer;
  const label = value => value === 'default' ? 'Model default' : value[0].toUpperCase() + value.slice(1);
  const lookup = id => catalog.options.find(item => item.id === id);
  const global = lookup(catalog.provider);
  if (schedule) provider.add(new Option('Use global settings', ''));
  else {
    const placeholder = new Option('Choose a provider', '');
    placeholder.disabled = true;
    provider.add(placeholder);
  }
  for (const item of catalog.options) provider.add(new Option(item.name, item.id));
  if (initial && !lookup(initial.provider)) {
    const unavailable = new Option('Unavailable provider', initial.provider);
    unavailable.disabled = true;
    provider.add(unavailable);
  }
  provider.value = initial?.provider || '';

  function efforts(values, selected) {
    effort.replaceChildren(...values.map(v => new Option(label(v), v)));
    if (!values.includes(selected)) {
      effort.add(new Option(label(selected) + ' (unavailable)', selected));
      info.textContent = 'Choose a supported reasoning effort.';
    }
    effort.value = selected;
    effort.parentElement.hidden = effort.options.length < 2;
  }
  function capabilities(selected = 'default', wait = 0) {
    if (lookup(provider.value)?.configured) info.textContent = '';
    clearTimeout(timer);
    const current = ++revision;
    efforts([selected], selected);
    if (!model.value.trim()) return;
    const query = new URLSearchParams({ provider: provider.value, model: model.value.trim() });
    timer = setTimeout(async () => {
      try {
        const data = await api('/api/schedules/summary-model-efforts?' + query);
        if (current === revision) efforts(data.efforts, selected);
      } catch {
        if (current === revision) info.textContent = 'Could not check this model. Review the model ID.';
      }
    }, wait);
  }
  function render(saved) {
    revision++;
    clearTimeout(timer);
    const item = lookup(provider.value);
    const fixed = !!item?.profileVersion;
    const visible = !!item && !fixed;
    preset.parentElement.hidden = !visible;
    model.parentElement.hidden = true;
    effort.parentElement.hidden = true;
    info.textContent = '';
    if (!provider.value) {
      if (schedule && global) info.textContent = [global.name, global.model,
        global.effort !== 'default' && label(global.effort), !global.configured && 'API key not configured'].filter(Boolean).join(' · ');
    } else if (!item) info.textContent = 'Provider unavailable. Select another provider.';
    else if (fixed) {
      info.textContent = saved?.profileVersion && saved.profileVersion !== item.profileVersion ?
        'Profile changed. Switch providers and select it again to use the new destination.' : item.model + ' · ' + item.endpoint;
    } else {
      if (!item.configured) info.textContent = 'Save an API key in AI settings before processing.';
      const options = document.getElementById('ai-' + item.id + '-models')?.options || [];
      const ids = new Set([item.model, ...Array.from(options, option => option.value)]);
      model.value = saved?.model ?? item.model;
      preset.replaceChildren(...Array.from(ids, id => new Option(id, id)), new Option('Custom model ID…', ''));
      preset.value = ids.has(model.value) ? model.value : '';
      model.parentElement.hidden = !!preset.value;
      capabilities(saved ? saved.effort ?? 'default' : item.effort);
    }
  }
  function emit() {
    const item = lookup(provider.value);
    if (!item) return change(null);
    change(item.profileVersion ? { provider: item.id, profileVersion: item.profileVersion } :
      { provider: item.id, model: model.value.trim(), ...(effort.value !== 'default' && { effort: effort.value }) });
  }
  provider.onchange = () => { render(); emit(); };
  preset.onchange = () => {
    model.parentElement.hidden = !!preset.value;
    if (preset.value) model.value = preset.value;
    else { model.focus(); model.select(); }
    capabilities(); emit();
  };
  model.oninput = () => { capabilities('default', 200); emit(); };
  effort.onchange = () => { if (lookup(provider.value)?.configured) info.textContent = ''; emit(); };
  render(initial);
}

const SummaryInstructions = (() => {
  const prompt = document.getElementById('schedule-prompt');
  const expanded = document.getElementById('expanded-summary-prompt');
  const dialog = document.getElementById('summary-prompt-dialog');
  const details = document.getElementById('schedule-summary');
  const expandButton = document.getElementById('schedule-prompt-expand');
  const exampleButton = document.getElementById('schedule-prompt-example');
  const feedback = document.getElementById('schedule-prompt-feedback');
  const ai = document.getElementById('schedule-ai');
  const summary = document.getElementById('schedule-summary-picker');
  const insights = document.getElementById('schedule-insights-picker');
  const changes = {};
  let savedSummary, savedInsights, contextVersion = 0, providerVersion = 0, exampleBusy = false;
  function update() {
    const instructions = prompt.value.trim() ? 'Custom instructions' : 'Default instructions';
    document.getElementById('schedule-summary-state').textContent = instructions;
    document.getElementById('schedule-prompt-count').textContent = `${prompt.value.length.toLocaleString('en-US')} / 8,000 characters`;
    const custom = [savedSummary, !insights.hidden && savedInsights].filter(Boolean).length;
    document.getElementById('schedule-ai-state').textContent = custom ?
      custom + (custom === 1 ? ' custom model' : ' custom models') : 'Use global settings';
  }
  function expandedCount() {
    document.getElementById('expanded-prompt-count').textContent = `${expanded.value.length.toLocaleString('en-US')} / 8,000 characters`;
  }
  function reset(value = '', selection = null, issueSelection = null) {
    contextVersion++;
    providerVersion++;
    savedSummary = selection;
    savedInsights = issueSelection;
    delete changes.summaryModel;
    delete changes.issueInsightsModel;
    prompt.value = value;
    feedback.textContent = '';
    details.open = !!value.trim();
    insights.hidden = !PluginUI.isActive('issue-insights');
    ai.open = !!selection || (!insights.hidden && !!issueSelection);
    if (dialog.open) dialog.close();
    summary.replaceChildren();
    insights.replaceChildren();
    update();
    void refreshProvider();
  }
  async function refreshProvider() {
    const version = ++providerVersion;
    insights.hidden = !PluginUI.isActive('issue-insights');
    update();
    if (!ai.open) return;
    summary.textContent = 'Loading providers…';
    insights.replaceChildren();
    try {
      const catalog = await api('/api/schedules/ai-options');
      if (version !== providerVersion) return;
      modelPicker(summary, 'Meeting Summary', catalog, savedSummary, value => {
        changes.summaryModel = savedSummary = value; update();
      }, true);
      if (!insights.hidden) modelPicker(insights, 'Issue Insights', catalog, savedInsights, value => {
        changes.issueInsightsModel = savedInsights = value; update();
      }, true);
    } catch {
      if (version === providerVersion) summary.textContent = 'Could not load AI settings. Reopen to try again.';
    }
  }
  ai.addEventListener('toggle', refreshProvider);
  window.addEventListener('plugins-changed', () => {
    if (insights.hidden === PluginUI.isActive('issue-insights')) void refreshProvider();
  });
  function payload() {
    const result = { ...changes };
    if (!PluginUI.isActive('issue-insights')) delete result.issueInsightsModel;
    return result;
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
