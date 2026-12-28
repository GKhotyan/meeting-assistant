const unavailable = {
  'no-transcript': 'Transcribe this meeting before extracting observations.',
  'no-candidates': 'No matching issues. Check the transcript mentions and saved Jira sources.',
  'over-budget': 'The transcript exceeds this model’s context limit. Choose a model with a larger context window.',
};

export function mount({ element, meetingId, api, signal }) {
  const panel = document.createElement('article');
  panel.className = 'insights-panel';
  panel.innerHTML = `
    <h3>Issue Insights <span data-status role="status"></span></h3>
    <p data-result hidden></p>
    <p data-message class="muted" role="status"></p>
    <button data-open type="button" disabled>Extract Issue Insights</button>
    <form hidden>
      <div class="insights-fields">
        <label>Provider<select name="provider"></select></label>
        <label>Model<input name="model" maxlength="128" required></label>
        <label hidden>Reasoning effort<select name="effort"></select></label>
      </div>
      <p data-preview role="status"></p>
      <p data-destination class="muted"></p>
      <div class="actions"><button type="submit" disabled>Extract</button>
        <button type="button" data-cancel class="secondary">Cancel</button></div>
    </form>`;
  element.replaceChildren(panel);
  const el = selector => panel.querySelector(selector);
  const status = el('[data-status]'), result = el('[data-result]'), message = el('[data-message]');
  const open = el('[data-open]'), form = el('form'), submit = el('[type=submit]'), cancel = el('[data-cancel]');
  const { provider, model, effort } = form.elements;
  const previewText = el('[data-preview]'), destination = el('[data-destination]');
  const call = (path, body) => api('/api/plugins/issue-insights/' + path + '?meetingId=' + encodeURIComponent(meetingId),
    body ? 'POST' : 'GET', body, signal);
  let snapshot, reviewed, revision = 0, timer, sending = false;
  function reset() {
    revision++;
    clearTimeout(timer);
    reviewed = null;
    submit.disabled = true;
    destination.textContent = '';
  }
  function close() {
    reset();
    form.hidden = true;
    open.hidden = false;
  }
  function noun(n, singular, plural) { return n + ' ' + (n === 1 ? singular : plural); }
  async function refresh() {
    open.disabled = true;
    try {
      snapshot = await call('status');
      if (signal.aborted) return;
      const { latest, saved, fresh, options } = snapshot;
      const processing = latest === 'running';
      const failed = ['failed', 'cancelled', 'interrupted'].includes(latest);
      status.textContent = processing ? 'Processing' : failed ? 'Failed' : fresh === 'stale' ? 'Outdated' :
        saved ? 'Completed' : options.length ? 'Not processed' : 'Unavailable';
      const c = saved?.counts;
      const stats = c ? [noun(c.observations, 'observation saved', 'observations saved'),
        noun(c.issues, 'linked issue', 'linked issues'), ...(c.unlinked ? [c.unlinked + ' unlinked'] : []),
        ...['blockers', 'decisions', 'risks'].filter(k => c[k]).map(k => noun(c[k], k.slice(0, -1), k))] : [];
      result.hidden = !saved;
      result.textContent = saved ? ['Saved result', saved.model, ...stats,
        ...(saved.durationMs != null ? [(saved.durationMs / 1000).toFixed(1) + ' s'] : []),
        ...(fresh === 'stale' ? ['Outdated'] : [])].join(' · ') : '';
      message.textContent = processing ? 'Extracting observations…' : failed ?
        (snapshot.error === 'invalid' ? 'The model returned an invalid response.' : 'The last extraction did not finish successfully.') :
        !options.length ? 'Configure a provider in AI settings to extract observations.' : '';
      open.textContent = saved ? 'Extract again' : 'Extract Issue Insights';
      open.hidden = processing;
      open.disabled = !options.length || processing;
      if (processing) timer = setTimeout(refresh, 1200);
    } catch (error) {
      if (signal.aborted) return;
      snapshot = null;
      result.hidden = true;
      status.textContent = 'Unavailable';
      message.textContent = error.message;
      open.textContent = 'Refresh'; open.hidden = false; open.disabled = false;
    }
  }
  async function preview() {
    reset();
    const version = revision;
    const body = { provider: provider.value, model: model.value.trim(), effort: effort.value || 'default', force: !!snapshot.saved };
    previewText.textContent = 'Checking sources…';
    try {
      const p = await call('preview', body);
      if (version !== revision || signal.aborted) return;
      if (p.running || p.saved !== !!snapshot.saved) { close(); await refresh(); return; }
      effort.replaceChildren(...p.efforts.map(v => new Option(v === 'default' ? 'Model default' : v, v)));
      effort.value = body.effort;
      effort.parentElement.hidden = p.efforts.length < 2;
      destination.textContent = 'Send to ' + p.destination.endpoint;
      const parts = [p.state === 'no-transcript' ? 'Transcript unavailable' : 'Transcript available',
        noun(p.candidates, 'candidate issue', 'candidate issues'), '≈ ' + p.approximateInputTokens.toLocaleString('en-US') + ' input tokens',
        p.jira || p.additional ? 'Saved Jira context available' : 'No saved Jira details'];
      if (p.excluded) parts.push(noun(p.excluded, 'unverified issue excluded', 'unverified issues excluded'));
      if (p.shortened) parts.push('Jira descriptions shortened');
      if (p.additional === 'Partial') parts.push('Partial additional Jira list');
      if (p.screenCoverage) parts.push(p.screenCoverage.processed + '/' + p.screenCoverage.total + ' screenshots analyzed');
      if (unavailable[p.state]) parts.push(unavailable[p.state]);
      if (body.force) parts.push((p.reusable ? 'A matching result is already saved. ' : '') + 'Extracting again sends a new request to the model.');
      previewText.textContent = parts.join(' · ');
      status.textContent = p.state === 'ready' ? 'Ready' : 'Unavailable';
      if (p.state === 'ready') { reviewed = { ...body, formVersion: p.formVersion }; submit.disabled = false; }
    } catch (error) {
      if (version === revision && !signal.aborted) { previewText.textContent = error.message; status.textContent = 'Unavailable'; }
    }
  }
  function selectProvider() {
    const option = snapshot.options.find(o => o.id === provider.value);
    model.value = option.model; model.readOnly = option.fixed;
    model.setAttribute('list', 'ai-' + option.id + '-models');
    effort.replaceChildren(new Option(option.effort, option.effort));
    effort.parentElement.hidden = true;
    void preview();
  }
  open.onclick = () => {
    if (!snapshot) { void refresh(); return; }
    provider.replaceChildren(...snapshot.options.map(o => new Option(o.name, o.id)));
    if (snapshot.options.some(o => o.id === snapshot.provider)) provider.value = snapshot.provider;
    open.hidden = true; form.hidden = false; message.textContent = '';
    submit.textContent = snapshot.saved ? 'Extract again' : 'Extract';
    selectProvider(); provider.focus();
  };
  provider.onchange = selectProvider;
  model.oninput = () => {
    reset();
    effort.replaceChildren(); effort.parentElement.hidden = true;
    previewText.textContent = 'Checking model…';
    timer = setTimeout(preview, 300);
  };
  effort.onchange = preview;
  cancel.onclick = () => { close(); void refresh(); open.focus(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!reviewed || sending) return;
    const body = reviewed;
    sending = true; close(); open.hidden = true; status.textContent = 'Processing'; message.textContent = 'Starting extraction…';
    try { await call('start', body); if (!signal.aborted) await refresh(); }
    catch (error) {
      if (!signal.aborted) { await refresh(); message.textContent = error.message; }
    } finally { sending = false; }
  };
  signal.addEventListener('abort', reset, { once: true });
  void refresh();
  return () => { reset(); panel.remove(); };
}
