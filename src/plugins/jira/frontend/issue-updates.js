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
  const reload = node('button', 'Refresh form');
  reload.type = 'button';
  const actions = node('div', '', 'jira-fetch-actions');
  actions.append(picker, prepare, reload);
  const help = node('p', '', 'muted');
  const feedback = node('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  const skipped = node('p', '', 'muted');
  const warning = node('p', '', 'error');
  const review = node('p', 'Check that each quote supports the proposed update. The app checks only that the quote appears in the summary. Nothing is posted to Jira.', 'muted');
  const results = node('ul', '', 'jira-issues');
  element.append(actions, help, warning, feedback, skipped, review, results);

  let state, timer, error = '', starting = false, displayed, action = 0;
  const selected = () => state?.sources.find(source => source.id === picker.value);
  function render() {
    const source = selected();
    picker.hidden = !state || state.sources.length < 2;
    picker.disabled = starting || !!error;
    reload.hidden = !error;
    const target = state?.destination;
    prepare.disabled = starting || !!error || !!state?.busy || !source?.ready || !source.formVersion || !target || source.status === 'completed';
    help.textContent = target ?
      'Send the saved summary and cached Jira details to ' + target.model + ' at ' + target.endpoint + '. Provider charges may apply.' :
      state?.hasSummary ? 'Configure the saved summary provider in AI settings.' : '';
    help.hidden = !help.textContent;
    feedback.className = error || source?.status === 'failed' ? 'error' : 'muted';
    const draft = source?.draft;
    warning.textContent = [
      state?.summaryStale && 'The saved summary is out of date. Review the transcript and summary instructions.',
      source?.stale && 'This preview is out of date. The saved summary or Jira issues changed or are unavailable.',
    ].filter(Boolean).join(' ');
    warning.hidden = !warning.textContent;
    review.hidden = !draft?.issues.length;
    const message = error || (starting || source?.status === 'running' ? 'Preparing Jira updates…' :
      !state ? 'Loading saved Jira issues…' :
      !state.hasSummary ? 'Generate a summary for this meeting first.' :
      source?.error || (draft && !source.stale ? draft.issues.length ? '' : 'No new updates found for these issues.' :
        state.busy ? 'Another Jira update preview is being prepared.' :
        !source?.ready ? 'Use Fetch issues on the Jira tab to load issues with complete descriptions.' : ''));
    if (feedback.textContent !== message) feedback.textContent = message;
    feedback.hidden = !message;
    skipped.textContent = source?.skipped ? 'Skipped issues without a complete saved description: ' + source.skipped : '';
    skipped.hidden = !skipped.textContent;
    const key = draft ? JSON.stringify(draft) : '';
    if (key !== displayed) {
      displayed = key;
      results.replaceChildren(...(draft?.issues ?? []).map(({ issueKey, text, evidence }) => {
        const row = node('li');
        row.append(node('strong', issueKey), node('p', text, 'jira-update-text'));
        if (evidence) {
          row.append(node('span', 'Quote from the saved summary', 'muted'),
            node('blockquote', evidence, 'jira-update-text'));
        } else {
          row.append(node('span', 'No quote was saved with this older preview.', 'muted'));
        }
        return row;
      }));
    }
  }
  const watching = () => state?.busy || state?.sources.some(source => source.draft || source.stale);
  function schedule() {
    clearTimeout(timer);
    if (!signal.aborted && !document.hidden && watching())
      timer = setTimeout(refresh, state.busy ? 1500 : 2500);
  }
  function apply(next) {
    const previous = picker.value;
    const current = selected();
    // Never switch a reviewed draft to another source when its report disappears.
    if ((current?.draft || current?.stale) && !next.sources.some(source => source.id === previous)) {
      next.sources.push({ id: current.id, title: current.title, stale: true, ready: false,
        error: 'This issue source is unavailable. Restore it or choose another source.' });
    }
    if (!state || next.sources.length !== state.sources.length || next.sources.some((source, i) =>
      source.id !== state.sources[i].id || source.title !== state.sources[i].title)) {
      picker.replaceChildren(...next.sources.map(source => new Option(source.title, source.id)));
    }
    state = next;
    picker.value = (next.sources.find(source => source.id === previous) ??
      next.sources.find(source => source.status === 'running') ??
      next.sources.find(source => source.draft) ??
      next.sources.find(source => source.ready) ?? next.sources[0])?.id ?? '';
    schedule();
    render();
  }
  async function refresh() {
    if (signal.aborted || document.hidden || starting || reload.disabled) return;
    const current = action;
    clearTimeout(timer);
    reload.disabled = true;
    try {
      const next = await api(path, 'GET', undefined, signal);
      if (!signal.aborted && current === action) { error = ''; apply(next); }
    } catch (failure) {
      if (!signal.aborted && current === action) {
        error = failure.message;
        schedule();
        render();
      }
    } finally {
      reload.disabled = false;
      if (current !== action && state?.busy) schedule();
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else void refresh();
  }, { signal });
  reload.addEventListener('click', refresh, { signal });
  picker.addEventListener('change', render, { signal });
  prepare.addEventListener('click', async () => {
    if (prepare.disabled || signal.aborted) return;
    const { id: source, formVersion } = selected();
    const { endpoint, model, confirmation } = state.destination;
    if (confirmation && !window.confirm('The original AI connection is unknown or has changed. Send the saved summary and cached Jira details to ' +
      model + ' at ' + endpoint + '? Provider charges may apply.')) return;
    // A status read started before this POST must not overwrite its response.
    action++;
    clearTimeout(timer);
    starting = true;
    error = '';
    render();
    try {
      const next = await api(path, 'POST', { source, formVersion, confirmation }, signal);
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
