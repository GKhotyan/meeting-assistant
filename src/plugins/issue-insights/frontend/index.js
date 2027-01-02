import { observationStats, renderObservations } from './observations.js';

const unavailable = {
  'no-transcript': 'Transcribe this meeting before extracting observations.',
  'no-candidates': 'No issue references were found in this meeting.',
  'over-budget': 'The transcript exceeds this model’s context limit. Choose a model with a larger context window.',
};

export function mount({ element, meetingId, api, signal }) {
  const panel = document.createElement('article');
  panel.className = 'insights-panel';
  panel.innerHTML = `
    <h3>Issue Insights <span data-status role="status"></span></h3>
    <p data-result hidden></p>
    <p data-message class="muted" role="status"></p>
    <form hidden>
      <p data-next></p>
      <div class="insights-fields" hidden>
        <label>Provider<select name="provider"></select></label>
        <label>Model<select name="modelChoice"></select></label>
        <label hidden><span data-model-label>Custom model ID</span><input name="model" maxlength="128"
          autocomplete="off" spellcheck="false" required></label>
        <label hidden>Reasoning effort<select name="effort"></select></label>
      </div>
      <p data-preview role="status"></p>
      <p data-destination class="muted"></p>
      <div class="insights-controls">
        <button type="submit" disabled>Extract Issue Insights</button>
        <button data-open type="button" class="secondary" aria-expanded="false">Settings</button>
        <button type="button" data-cancel class="secondary" hidden>Reset selection</button>
        <button data-refresh type="button" class="secondary">Refresh</button>
      </div>
    </form>
    <div class="insights-view" role="region" aria-label="Saved observations"></div>`;
  element.replaceChildren(panel);
  const el = selector => panel.querySelector(selector);
  const status = el('[data-status]'), result = el('[data-result]'), message = el('[data-message]');
  const open = el('[data-open]'), form = el('form'), submit = el('[type=submit]'), cancel = el('[data-cancel]');
  const { provider, modelChoice, model, effort } = form.elements;
  const fields = el('.insights-fields'), nextModel = el('[data-next]');
  const modelLabel = el('[data-model-label]');
  const previewText = el('[data-preview]'), destination = el('[data-destination]');
  const call = (path, body) => api('/api/plugins/issue-insights/' + path + '?meetingId=' + encodeURIComponent(meetingId),
    body ? 'POST' : 'GET', body, signal);
  const view = el('.insights-view'), reload = el('[data-refresh]');
  let snapshot, details, attemptedVersion, reviewed, revision = 0, previewTimer, pollTimer, pending, sending = false;
  function reset() {
    revision++;
    clearTimeout(previewTimer);
    reviewed = null;
    submit.disabled = true;
    destination.textContent = nextModel.textContent = '';
  }
  function close() {
    reset();
    fields.hidden = cancel.hidden = true;
    open.setAttribute('aria-expanded', 'false');
    previewText.textContent = nextModel.textContent = '';
    form.hidden = true;
  }
  function noun(n, singular, plural) { return n + ' ' + (n === 1 ? singular : plural); }
  function renderStats() {
    const { saved, fresh } = snapshot;
    const c = details ? observationStats(details) : saved?.counts;
    const stats = c && (!details?.limited || c.observations) ?
      [noun(c.observations, details?.limited ? 'visible observation' : 'observation saved',
        details?.limited ? 'visible observations' : 'observations saved'),
        noun(c.issues, 'linked issue', 'linked issues'), ...(c.unlinked ? [c.unlinked + ' unlinked'] : []),
        ...['blockers', 'decisions', 'risks'].filter(k => c[k]).map(k => noun(c[k], k.slice(0, -1), k))] : [];
    result.hidden = !saved;
    result.textContent = saved ? ['Saved result', ...(saved.model === 'none' ? [] : [saved.model]), ...stats,
      ...(saved.durationMs != null ? [(saved.durationMs / 1000).toFixed(1) + ' s'] : []),
      ...(fresh === 'stale' ? ['Outdated'] : fresh === 'unavailable' ? ['Source unavailable'] : [])].join(' · ') : '';
  }
  async function read(force) {
    const next = await call('status');
    if (signal.aborted) return;
    const changed = !snapshot || snapshot.viewVersion !== next.viewVersion || snapshot.latest !== next.latest ||
      JSON.stringify(snapshot.options) !== JSON.stringify(next.options) || snapshot.provider !== next.provider || snapshot.modelError !== next.modelError;
    snapshot = next;
    const { latest, saved, fresh, options, viewVersion } = next;
    const processing = latest === 'running', failed = ['failed', 'cancelled', 'interrupted'].includes(latest);
    // A background status refresh must not replace a one-run choice with the default destination.
    const reviewAgain = changed && !cancel.hidden && !processing && !sending && !force;
    if (changed || force || sending || processing) close();
    if (form.hidden) status.textContent = processing ? 'Processing' : failed ? 'Failed' : fresh === 'stale' ? 'Outdated' :
      saved ? 'Completed' : options.length ? 'Not processed' : 'Unavailable';
    message.textContent = processing ? 'Extracting observations…' : failed ?
      (next.error === 'invalid' ? 'The model returned an invalid response.' : 'The last extraction did not finish successfully.') :
      !options.length ? 'Configure a provider in AI settings to extract observations.' : '';
    if (!processing && !sending && form.hidden) {
      form.hidden = false;
      open.hidden = false;
      open.disabled = !options.length;
      modelChoice.replaceChildren();
      model.parentElement.hidden = effort.parentElement.hidden = true;
      submit.textContent = saved ? 'Extract again' : 'Extract Issue Insights';
      provider.replaceChildren(new Option('Choose a provider', ''), ...options.map(o => new Option(o.name, o.id)));
      model.disabled = true;
      if (reviewAgain) {
        previewText.textContent = 'Inputs changed. Select a model in Settings or refresh to review the default.';
        cancel.hidden = false;
        if (!saved) status.textContent = 'Unavailable';
      } else if (next.modelError) {
        previewText.textContent = next.modelError;
        if (!saved) status.textContent = 'Unavailable';
      } else if (options.length) void preview(true);
    }
    if (attemptedVersion !== viewVersion || !saved) {
      details = null;
      view.textContent = saved ? 'Loading saved observations…' : '';
    }
    renderStats();
    if (saved && (force || attemptedVersion !== viewVersion)) {
      attemptedVersion = viewVersion;
      try {
        const response = await call('observations');
        if (signal.aborted) return;
        if (response.viewVersion !== viewVersion) {
          details = attemptedVersion = null;
          snapshot.saved.counts = undefined;
          view.textContent = 'Refreshing saved observations…';
          renderStats();
          return;
        }
        if (!details) renderObservations(view, response);
        details = response;
        renderStats();
      } catch {
        if (signal.aborted) return;
        details = null;
        snapshot.saved.counts = undefined;
        view.textContent = 'Could not load saved observations. Select Refresh to try again.';
        renderStats();
      }
    }
  }
  function refresh(force = false) {
    if (signal.aborted) return;
    if (pending) return force ? pending.then(() => refresh(true)) : pending;
    clearTimeout(pollTimer);
    pending = read(force).catch(error => {
      if (signal.aborted) return;
      snapshot = details = attemptedVersion = null;
      close();
      view.replaceChildren();
      result.hidden = true;
      status.textContent = 'Unavailable';
      message.textContent = error.message;
      open.hidden = true;
    }).finally(() => {
      pending = null;
      if (!signal.aborted && !sending && !document.hidden)
        pollTimer = setTimeout(refresh, snapshot?.latest === 'running' ? 1200 : 5000);
    });
    return pending;
  }
  reload.onclick = () => void refresh(true);
  function refreshVisible() {
    if (!document.hidden && !sending) void refresh();
  }
  window.addEventListener('focus', refreshVisible, { signal });
  document.addEventListener('visibilitychange', refreshVisible, { signal });
  async function preview(defaults = false) {
    reset();
    const version = revision;
    const force = !!snapshot.saved;
    const body = defaults ? { useDefaults: true, force } :
      { provider: provider.value, model: model.value.trim(), effort: effort.value || 'default', force };
    if (!defaults && !body.model) { previewText.textContent = 'Enter a model ID.'; return; }
    previewText.textContent = 'Checking sources…';
    try {
      const p = await call('preview', body);
      if (version !== revision || signal.aborted) return;
      if (p.running || p.saved !== !!snapshot.saved) { close(); await refresh(); return; }
      const target = p.destination;
      if (defaults) {
        provider.value = target.provider;
        selectProvider(target);
      }
      nextModel.textContent = ['Next extraction', target.name, target.model,
        target.effort !== 'default' && target.effort].filter(Boolean).join(' · ');
      effort.replaceChildren(...p.efforts.map(v => new Option(v === 'default' ? 'Model default' : v, v)));
      effort.value = target.effort;
      effort.parentElement.hidden = p.efforts.length < 2;
      destination.textContent = 'Send to ' + p.destination.endpoint;
      const parts = [p.state === 'no-transcript' ? 'Transcript unavailable' : 'Transcript available',
        noun(p.candidates, 'candidate issue', 'candidate issues'), '≈ ' + p.approximateInputTokens.toLocaleString('en-US') + ' input tokens',
        p.jira || p.additional ? 'Saved Jira context available' : 'No saved Jira details'];
      if (p.excluded) parts.push(noun(p.excluded, 'unverified issue excluded', 'unverified issues excluded'));
      if (p.shortened) parts.push('Jira descriptions shortened');
      if (p.additional === 'Partial') parts.push('Partial additional Jira list');
      if (p.screenCoverage) parts.push(p.screenCoverage.processed + '/' + p.screenCoverage.total + ' screenshots analyzed');
      if (p.state === 'no-candidates' && p.excluded)
        parts.push('Issue references found. Use Fetch issues on the Jira tab to confirm access, then try again.');
      else if (unavailable[p.state]) parts.push(unavailable[p.state]);
      if (body.force) parts.push((p.reusable ? 'A matching result is already saved. ' : '') + 'Extracting again sends a new request to the model.');
      previewText.textContent = parts.join(' · ');
      if (!snapshot.saved && !snapshot.latest) status.textContent = p.state === 'ready' ? 'Ready' : 'Unavailable';
      if (p.state === 'ready') { reviewed = { ...body, formVersion: p.formVersion }; submit.disabled = false; }
    } catch (error) {
      if (version === revision && !signal.aborted) { previewText.textContent = error.message; if (!snapshot.saved) status.textContent = 'Unavailable'; }
    }
  }
  function selectProvider(target) {
    const option = snapshot.options.find(o => o.id === provider.value);
    if (!option) {
      reset();
      modelChoice.replaceChildren();
      effort.parentElement.hidden = model.parentElement.hidden = true;
      model.disabled = true;
      previewText.textContent = 'Choose a provider.';
      return;
    }
    model.value = target?.model ?? option.model;
    model.readOnly = option.fixed;
    model.disabled = !option.fixed;
    model.parentElement.hidden = !option.fixed;
    modelLabel.textContent = option.fixed ? 'Model' : 'Custom model ID';
    modelChoice.parentElement.hidden = option.fixed;
    if (!option.fixed) {
      const suggestions = document.getElementById('ai-' + option.id + '-models')?.options ?? [];
      const models = new Set([model.value, option.model, ...Array.from(suggestions, item => item.value)]);
      modelChoice.replaceChildren(...Array.from(models, id => new Option(id, id)), new Option('Custom model ID…', ''));
      modelChoice.value = model.value;
    }
    effort.replaceChildren(new Option(option.effort, option.effort));
    effort.parentElement.hidden = true;
    if (!target) void preview();
  }
  open.onclick = () => {
    fields.hidden = !fields.hidden;
    open.setAttribute('aria-expanded', String(!fields.hidden));
    if (!fields.hidden) provider.focus();
  };
  fields.onchange = fields.oninput = () => { cancel.hidden = false; };
  provider.onchange = () => selectProvider();
  modelChoice.onchange = () => {
    const custom = !modelChoice.value;
    model.disabled = !custom;
    model.parentElement.hidden = !custom;
    if (custom) { model.focus(); model.select(); }
    else model.value = modelChoice.value;
    effort.replaceChildren();
    void preview();
  };
  model.oninput = () => {
    reset();
    effort.replaceChildren(); effort.parentElement.hidden = true;
    previewText.textContent = 'Checking model…';
    previewTimer = setTimeout(preview, 300);
  };
  effort.onchange = () => preview();
  cancel.onclick = () => { close(); void refresh(true); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!reviewed || sending) return;
    const body = reviewed;
    if (body.force && !window.confirm('Extract again? ' + nextModel.textContent + ' · ' + destination.textContent +
        '. Provider charges may apply. The saved result is kept if extraction fails.')) return;
    sending = true; close(); status.textContent = 'Processing'; message.textContent = 'Starting extraction…';
    clearTimeout(pollTimer);
    await pending;
    if (signal.aborted) return;
    let error;
    try { await call('start', body); }
    catch (failure) { error = failure; }
    finally { sending = false; }
    if (signal.aborted) return;
    await refresh();
    if (error && !signal.aborted) message.textContent = error.message;
  };
  function stop() { reset(); clearTimeout(pollTimer); }
  signal.addEventListener('abort', stop, { once: true });
  void refresh();
  return () => { stop(); panel.remove(); };
}
