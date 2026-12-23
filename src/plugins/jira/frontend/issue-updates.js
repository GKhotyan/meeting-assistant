function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function mountIssueUpdates({ element, meetingId, api, signal }) {
  const path = '/api/plugins/jira/issue-updates?meetingId=' + encodeURIComponent(meetingId);
  const publishPath = '/api/plugins/jira/publish-issue-update?meetingId=' + encodeURIComponent(meetingId);
  const picker = node('select', '', 'jira-issue-source');
  picker.setAttribute('aria-label', 'Issue source');
  const reload = node('button', 'Refresh form');
  reload.type = 'button';
  const actions = node('div', '', 'jira-fetch-actions');
  actions.append(picker, reload);
  const help = node('p', '', 'muted');
  const feedback = node('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  const skipped = node('p', '', 'muted');
  const warning = node('p', '', 'error');
  const review = node('p', '', 'muted');
  const results = node('ul', '', 'jira-issues');
  const sendAll = node('button', 'Send all to Jira');
  sendAll.type = 'button';
  const batchStatus = node('p', '', 'muted');
  batchStatus.setAttribute('role', 'status');
  const batchActions = node('div', '', 'jira-fetch-actions');
  batchActions.append(sendAll, batchStatus);
  element.append(actions, help, warning, feedback, skipped, review, results, batchActions);

  let state, timer, error = '', displayed, batch;
  const publications = new Map();
  const selected = () => state?.sources.find(source => source.id === picker.value);
  const pending = source => (source?.publish ?? []).filter(({ formVersion }) => !publications.get(formVersion)?.sent);
  async function send(source, selection) {
    const { issueKey, formVersion } = selection;
    if (signal.aborted || publications.get(formVersion)?.busy || publications.get(formVersion)?.sent) return;
    publications.set(formVersion, { busy: true, message: 'Sending to Jira…' });
    render();
    try {
      await api(publishPath, 'POST', { source, issueKey, formVersion }, signal);
      publications.set(formVersion, { sent: true, message: 'Sent to Jira.' });
    } catch (failure) {
      publications.set(formVersion, { error: true, message: failure.message });
    }
    if (!signal.aborted) render();
    return !!publications.get(formVersion)?.sent;
  }

  function publicationControls(row, source, issueKey) {
    const selection = source.publish?.find(item => item.issueKey === issueKey);
    if (!selection) return;
    const progress = publications.get(selection.formVersion);
    const label = node('p', selection.destination.field + ' · ' + selection.destination.url, 'muted');
    const button = node('button', 'Send to Jira');
    button.type = 'button';
    button.setAttribute('aria-label', 'Send to Jira for ' + selection.destination.issueKey);
    button.disabled = !!batch?.running || !!progress?.busy || !!progress?.sent;
    button.addEventListener('click', () => void send(source.id, selection));
    const message = node('p', progress?.message, progress?.error ? 'error' : 'muted');
    message.setAttribute('role', 'status');
    message.hidden = !progress;
    row.append(label, button, message);
  }

  function render() {
    const source = selected();
    picker.hidden = !state || state.sources.length < 2;
    picker.disabled = !!error || !!batch?.running;
    reload.hidden = !error;
    help.textContent = state?.copiedFromSummary ? 'These updates are copied from the saved summary.' : '';
    help.hidden = !help.textContent;
    feedback.className = error || source?.status === 'failed' ? 'error' : 'muted';
    const draft = source?.draft;
    warning.textContent = [
      state?.summaryStale && 'The saved summary is out of date. Review the transcript and summary instructions.',
      source?.stale && 'This preview is out of date. The saved summary or Jira issues changed or are unavailable.',
      source?.partial && 'Some issues were outside the Jira context used for this summary.',
    ].filter(Boolean).join(' ');
    warning.hidden = !warning.textContent;
    review.hidden = !draft?.issues.length;
    review.textContent = (state?.copiedFromSummary ? 'Review the copied text and its destination.' :
      'Check that each quote supports the proposed update.') + ' Sending writes the text to an empty Meeting Assistant Comment field.';
    const message = error || (!state ? 'Loading saved Jira issues…' :
      !state.hasSummary ? 'Generate a summary for this meeting first.' :
      state.summaryProcessing ? 'Waiting for summary generation to finish…' :
      source?.error || (!source?.ready && !draft?.issues.length ? 'Use Fetch issues on the Jira tab to load the issue destinations.' :
        !draft?.issues.length ? 'The saved summary has no Jira additions for the issues in this source.' : ''));
    if (feedback.textContent !== message) feedback.textContent = message;
    feedback.hidden = !message;
    skipped.textContent = source?.skipped ?
      (state?.copiedFromSummary ? 'Issues unavailable in Jira: ' : 'Skipped issues without a complete saved description: ') + source.skipped : '';
    skipped.hidden = !skipped.textContent;
    sendAll.hidden = !source?.publish?.length;
    const queue = pending(source);
    sendAll.disabled = !!batch?.running || !queue.length || queue.some(({ formVersion }) => publications.get(formVersion)?.busy);
    const outcome = batch?.source === source?.id && batch;
    const batchMessage = !outcome ? '' : outcome.running ?
      'Sending to Jira… ' + outcome.completed + ' of ' + outcome.total + ' processed.' :
      'Sent to Jira: ' + outcome.sent + ' of ' + outcome.total + '.';
    if (batchStatus.textContent !== batchMessage) batchStatus.textContent = batchMessage;
    batchStatus.hidden = !batchMessage;
    const key = draft ? JSON.stringify([source.id, draft, source.publish, !!batch?.running,
      source.publish?.map(selection => publications.get(selection.formVersion))]) : '';
    if (key !== displayed) {
      displayed = key;
      results.replaceChildren(...(draft?.issues ?? []).map(({ issueKey, text, evidence }) => {
        const row = node('li');
        row.append(node('strong', issueKey), node('p', text, 'jira-update-text'));
        if (evidence && evidence !== text) {
          row.append(node('span', 'Quote from the saved summary', 'muted'),
            node('blockquote', evidence, 'jira-update-text'));
        } else if (!evidence) {
          row.append(node('span', 'No quote was saved with this older preview.', 'muted'));
        }
        publicationControls(row, source, issueKey);
        return row;
      }));
    }
  }
  const watching = () => state?.hasSummary || state?.summaryProcessing;
  function schedule() {
    clearTimeout(timer);
    if (!signal.aborted && !document.hidden && watching())
      timer = setTimeout(refresh, 2500);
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
      next.sources.find(source => source.draft?.issues.length) ??
      next.sources.find(source => source.ready) ?? next.sources[0])?.id ?? '';
    schedule();
    render();
  }
  async function refresh() {
    if (signal.aborted || document.hidden || reload.disabled) return;
    clearTimeout(timer);
    reload.disabled = true;
    try {
      const next = await api(path, 'GET', undefined, signal);
      if (!signal.aborted) { error = ''; apply(next); }
    } catch (failure) {
      if (!signal.aborted) {
        error = failure.message;
        schedule();
        render();
      }
    } finally {
      reload.disabled = false;
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else void refresh();
  }, { signal });
  reload.addEventListener('click', refresh, { signal });
  picker.addEventListener('change', render, { signal });
  sendAll.addEventListener('click', async () => {
    if (sendAll.disabled || signal.aborted) return;
    const source = selected();
    // Each request uses the version displayed when the button was clicked.
    const queue = pending(source);
    batch = { source: source.id, total: queue.length, completed: 0, sent: 0, running: true };
    render();
    try {
      for (const selection of queue) {
        if (signal.aborted) break;
        if (await send(source.id, selection)) batch.sent++;
        batch.completed++;
        if (!signal.aborted) render();
      }
    } finally {
      batch.running = false;
      if (!signal.aborted) render();
    }
  }, { signal });
  render();
  void refresh();
  return () => clearTimeout(timer);
}
