function node(tag, text = '', className = '') {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = className;
  return el;
}
function toggle(label, checked) {
  const element = node('label', '', 'automation-toggle');
  const input = node('input');
  input.type = 'checkbox';
  input.checked = !!checked;
  element.append(input, label);
  return { element, input };
}
function button(text, run) {
  const el = node('button', text, 'secondary');
  el.type = 'button';
  el.addEventListener('click', run);
  return el;
}
const path = id => '/api/projects/' + encodeURIComponent(id) + '/plugins/jira/additional-options';

function editor({ element, api, signal, scope, saved, manual }) {
  const destination = node('p', scope.site + ' · ' + scope.projectKey + ' (ID ' + scope.projectId + ')', 'muted');
  const summary = toggle('Use in Meeting Summary', saved?.summary);
  const insights = toggle('Use in Issue Insights', saved?.insights);
  const mode = node('select');
  mode.setAttribute('aria-label', 'Issue selection');
  mode.append(new Option('Select statuses', 'statuses'), new Option('Custom JQL', 'jql'));
  mode.value = saved?.mode || 'statuses';
  const jql = node('textarea');
  jql.rows = 3;
  jql.maxLength = 2000;
  jql.spellcheck = false;
  jql.setAttribute('aria-label', 'Custom JQL');
  jql.placeholder = 'status IN ("In Development", "Testing")';
  jql.value = saved?.jql || '';
  const byQuery = node('div');
  byQuery.append(jql, node('p', 'Restricted to this project. Do not enter credentials.', 'muted'));
  const byStatus = node('div');
  const list = node('div', '', 'jira-status-choices');
  let chosen = new Set(saved?.statusIds ?? []);
  const selected = node('p', '', 'muted');
  const feedback = node('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  const confirmation = node('div');
  const controls = node('div', '', 'actions');
  const fields = node('fieldset', '', 'jira-additional-fields');
  let revision = 0;
  function change() {
    revision++;
    confirmation.replaceChildren();
    byStatus.hidden = mode.value !== 'statuses';
    byQuery.hidden = !byStatus.hidden;
    selected.textContent = chosen.size ? 'Selected status IDs · ' + [...chosen].join(', ') : 'Choose at least one status.';
    feedback.className = 'muted';
    feedback.textContent = (summary.input.checked || insights.input.checked) &&
      (byStatus.hidden ? jql.value.trim() : chosen.size) ? 'Ready' : 'Not configured';
  }
  function value() {
    if (!summary.input.checked && !insights.input.checked) throw Error('Choose at least one consumer.');
    if (mode.value === 'statuses' && !chosen.size) throw Error('Select at least one status.');
    if (mode.value === 'jql' && !jql.value.trim()) throw Error('Enter a JQL condition.');
    return { enabled: true, scopeVersion: scope.scopeVersion, summary: summary.input.checked,
      insights: insights.input.checked, mode: mode.value,
      ...(mode.value === 'statuses' ? { statusIds: [...chosen] } : { jql: jql.value.trim() }) };
  }
  async function run(action) {
    if (signal.aborted || fields.disabled) return;
    fields.disabled = true;
    feedback.className = 'muted';
    feedback.textContent = 'Fetching…';
    try {
      await action();
    } catch (error) {
      feedback.className = 'error';
      feedback.textContent = error.message;
    } finally { fields.disabled = false; }
  }
  const project = (action, config) => api(path(scope.localProjectId), 'POST',
    { action, config, formVersion: scope.projectForm ?? scope.formVersion }, signal);
  const load = button('Load statuses', () => run(async () => {
    const { statuses } = await project('statuses');
    const missing = [...chosen].filter(id => !statuses.some(s => s.id === id));
    list.replaceChildren(...[...statuses, ...missing.map(id => ({ id, name: 'Unavailable' }))].map(({ id, name }) => {
      const row = toggle(name + ' · ' + id, chosen.has(id));
      row.input.addEventListener('input', () => {
        if (row.input.checked) chosen.add(id);
        else chosen.delete(id);
      });
      return row.element;
    }));
    change();
    if (!statuses.length) feedback.textContent = 'No statuses available for this project.';
  }));
  byStatus.append(load, list, selected);
  const check = button('Check query', () => run(async () => {
    const result = await project('check', value());
    feedback.textContent = 'Query accepted · ' + (result.matches ? 'Matching issues found' : 'No matches') +
      (result.warnings.length ? ' · ' + result.warnings.join(', ') : '');
  }));
  controls.append(check);
  if (manual) {
    const review = button('Review fetch', () => run(async () => {
      const config = value();
      const version = revision;
      const result = await manual.review(config);
      const confirm = button('Fetch and use manual snapshot', () => run(async () => {
        if (version !== revision) throw Error('Review your selection again.');
        await manual.fetch(config, result.review);
      }));
      confirmation.replaceChildren(node('p', result.query),
        node('p', 'Fetch current Jira data now. This selects the new manual result and replaces any previous manual result. The recording-start snapshot is kept.'),
        confirm);
      feedback.textContent = 'Ready';
    }));
    controls.append(review);
  }
  fields.append(destination, mode, byStatus, byQuery, summary.element, insights.element,
    node('p', 'Candidates only. Summary may send details to your selected AI provider. Issue Insights requires access through Jira Analytics.', 'muted'),
    controls, feedback, confirmation);
  fields.addEventListener('input', change);
  element.append(fields);
  change();
  return value;
}

export async function mountSchedule({ element, api, signal, projectId, saved }) {
  if (!projectId) throw Error('Not configured · Choose a project linked to Jira.');
  const scope = await api(path(projectId), 'GET', undefined, signal);
  if (signal.aborted) return;
  if (saved && saved.scopeVersion !== scope.scopeVersion)
    throw Error('Unavailable · The Jira destination changed. Turn this option off and on to make a new selection.');
  element.replaceChildren(node('p', 'Fetch once when recording starts. Applies to future scheduled meetings.', 'muted'));
  return editor({ element, api, signal, scope, saved });
}

export function mountAdditional({ element, meetingId, api, signal }) {
  const disclosure = node('details', '', 'summary-instructions jira-additional');
  const body = node('div', '', 'summary-instructions-body');
  disclosure.append(node('summary', 'Additional Jira issues'), body);
  element.append(disclosure);
  const url = '/api/plugins/jira/additional?meetingId=' + encodeURIComponent(meetingId);
  let request;
  function render(scope, local) {
    if (local.aborted) return;
    const post = data => api(url, 'POST', { ...data, formVersion: scope.formVersion }, local);
    body.replaceChildren(node('p', scope.status + (scope.error ? ' · ' + scope.error : ''), 'muted'));
    for (const [slot, name] of [['start', 'Recording start'], ['manual', 'Manual']]) {
      const saved = scope[slot];
      if (!saved) continue;
      const line = node('p', [name, saved.status, saved.count + ' issues', new Date(saved.receivedAt).toLocaleString(),
        saved.summary && 'Meeting Summary', saved.insights && 'Issue Insights', ...saved.reasons,
        scope.selected === slot && 'Selected'].filter(Boolean).join(' · '));
      body.append(line);
      if (scope.canFetch && scope.selected !== slot) body.append(button('Use ' + name.toLowerCase() + ' snapshot', async () => {
        try { render(await post({ action: 'select', selected: slot }), local); }
        catch (error) { line.textContent = error.message; }
      }));
    }
    if (!scope.start && !scope.manual) body.append(node('p', 'No saved snapshot.', 'muted'));
    if (!scope.canFetch) {
      body.append(node('p', 'Manual fetch is available after recording and processing finish.', 'muted'));
      if (scope.status === 'Fetching') {
        const timer = setTimeout(() => { if (!local.aborted) refresh(); }, 1500);
        local.addEventListener('abort', () => clearTimeout(timer), { once: true });
      }
      return;
    }
    editor({ element: body, api, signal: local, scope, manual: {
      review: config => post({ action: 'review', config }),
      async fetch(config, review) {
        try { render(await post({ action: 'fetch', config, review }), local); }
        catch (error) {
          if (!local.aborted) await refresh(error.message);
        }
      },
    } });
  }
  async function refresh(error) {
    request?.abort();
    request = new AbortController();
    const local = AbortSignal.any([signal, request.signal]);
    body.replaceChildren(node('p', 'Loading…', 'muted'));
    try {
      render(await api(url, 'GET', undefined, local), local);
      if (error && !local.aborted) body.prepend(node('p', error, 'error'));
    } catch (e) {
      if (!local.aborted) body.replaceChildren(node('p', 'Unavailable · ' + e.message, 'error'));
    }
  }
  disclosure.addEventListener('toggle', () => {
    if (disclosure.open) void refresh();
    else request?.abort();
  }, { signal });
}
