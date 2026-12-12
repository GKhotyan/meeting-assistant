function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function mountIssueUpdates({ element, meetingId, api, signal }) {
  const path = '/api/plugins/jira/issue-updates?meetingId=' + encodeURIComponent(meetingId);
  const picker = node('select', '', 'jira-issue-source');
  picker.setAttribute('aria-label', 'Issue source');
  const prepare = node('button', 'Prepare updates');
  prepare.type = 'button';
  const actions = node('div', '', 'jira-fetch-actions');
  actions.append(picker, prepare);
  const help = node('p', 'Uses the AI model that generated the saved summary. Provider charges may apply.', 'muted');
  const feedback = node('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  const skipped = node('p', '', 'muted');
  const results = node('ul', '', 'jira-issues');
  element.append(actions, help, feedback, skipped, results);

  let state, timer, error = '', starting = false, displayed;
  const selected = () => state?.sources.find(source => source.id === picker.value);
  function render() {
    const source = selected();
    picker.hidden = !state || state.sources.length < 2;
    picker.disabled = starting;
    prepare.disabled = starting || !!state?.busy || !source?.ready;
    feedback.className = error || source?.status === 'failed' ? 'error' : 'muted';
    const draft = source?.draft;
    const message = error || (starting || source?.status === 'running' ? 'Preparing Jira updates…' :
      !state ? 'Loading saved Jira issues…' :
      !state.hasSummary ? 'Generate a summary for this meeting first.' :
      source?.error || (draft ? draft.issues.length ? '' : 'No new updates found for these issues.' :
        state.busy ? 'Another Jira update preview is being prepared.' :
        !source?.ready ? 'Use Fetch issues on the Jira tab to load issues with complete descriptions.' : ''));
    if (feedback.textContent !== message) feedback.textContent = message;
    feedback.hidden = !message;
    skipped.textContent = source?.skipped ? 'Skipped issues without a complete saved description: ' + source.skipped : '';
    skipped.hidden = !skipped.textContent;
    const key = draft ? JSON.stringify(draft) : '';
    if (key !== displayed) {
      displayed = key;
      results.replaceChildren(...(draft?.issues ?? []).map(({ issueKey, text }) => {
        const row = node('li');
        row.append(node('strong', issueKey), node('p', text, 'jira-update-text'));
        return row;
      }));
    }
  }
  function apply(next) {
    const previous = picker.value;
    if (!state || next.sources.length !== state.sources.length || next.sources.some((source, i) =>
      source.id !== state.sources[i].id || source.title !== state.sources[i].title)) {
      picker.replaceChildren(...next.sources.map(source => new Option(source.title, source.id)));
    }
    state = next;
    picker.value = (next.sources.find(source => source.id === previous) ??
      next.sources.find(source => source.status === 'running') ??
      next.sources.find(source => source.draft) ??
      next.sources.find(source => source.ready) ?? next.sources[0])?.id ?? '';
    clearTimeout(timer);
    if (state.busy) timer = setTimeout(refresh, 1500);
    render();
  }
  async function refresh() {
    if (signal.aborted || starting) return;
    try {
      const next = await api(path, 'GET', undefined, signal);
      if (!signal.aborted && !starting) { error = ''; apply(next); }
    } catch (failure) {
      if (!signal.aborted && !starting) {
        error = failure.message;
        if (state?.busy) timer = setTimeout(refresh, 1500);
        render();
      }
    }
  }
  picker.addEventListener('change', () => { error = ''; render(); }, { signal });
  prepare.addEventListener('click', async () => {
    if (prepare.disabled || signal.aborted) return;
    starting = true;
    error = '';
    render();
    try {
      const next = await api(path, 'POST', { source: picker.value }, signal);
      if (!signal.aborted) apply(next);
    } catch (failure) {
      if (!signal.aborted) error = failure.message;
    } finally {
      starting = false;
      if (!signal.aborted) render();
    }
  }, { signal });
  render();
  void refresh();
  return () => clearTimeout(timer);
}
