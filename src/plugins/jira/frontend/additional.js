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

export function consumers({ summary, insights }) {
  return summary && insights ? 'Summary and Issue Insights' : summary ? 'Meeting Summary' : insights ? 'Issue Insights' : '';
}

function statusPicker({ saved, load, signal, change }) {
  const picker = node('details', '', 'jira-status-picker');
  const title = node('summary', 'Statuses');
  const names = node('p', '', 'muted');
  const feedback = node('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  const search = node('input');
  search.type = 'search';
  search.placeholder = 'Find a status';
  search.setAttribute('aria-label', 'Find a status');
  const list = node('div', '', 'jira-status-choices');
  const chosen = new Set(saved?.statusIds ?? []);
  let options, pending = false;
  const retry = button('Try again', populate);
  retry.hidden = search.hidden = true;
  picker.append(title, search, list, feedback, retry);

  function renderSelection() {
    const available = options?.filter(option => chosen.has(option.id)) ?? [];
    const unknown = chosen.size - available.length;
    names.textContent = [
      ...available.map(option => option.label),
      unknown ? unknown + (options ? ' unavailable' : ' saved') + (unknown === 1 ? ' status' : ' statuses') : '',
    ].filter(Boolean).join(' · ');
    change();
  }
  function renderOptions() {
    if (!options) return;
    const missing = [...chosen].filter(id => !options.some(option => option.id === id));
    const rows = options.filter(option => option.label.toLowerCase().includes(search.value.trim().toLowerCase()));
    list.replaceChildren(...[...rows, ...missing.map((id, index) => ({
      id, label: missing.length === 1 ? 'Unavailable status' : 'Unavailable status ' + (index + 1),
    }))].map(({ id, label }) => {
      const row = toggle(label, chosen.has(id));
      row.input.addEventListener('change', () => {
        if (row.input.checked) chosen.add(id);
        else chosen.delete(id);
        if (missing.includes(id)) renderOptions();
        renderSelection();
      });
      return row.element;
    }));
    feedback.textContent = options.length ? rows.length ? '' : 'No matching statuses.' : 'No statuses available for this project.';
  }
  async function populate() {
    if (options || pending || signal.aborted) return;
    pending = true;
    retry.hidden = true;
    feedback.className = 'muted';
    feedback.textContent = 'Loading statuses…';
    try {
      const { statuses } = await load();
      if (signal.aborted) return;
      const names = new Map();
      for (const { name } of statuses) names.set(name, (names.get(name) ?? 0) + 1);
      const labels = new Map();
      options = statuses.map(({ id, name, issueTypes }) => {
        const label = names.get(name) > 1 && issueTypes?.length ? name + ' (' + issueTypes.join(', ') + ')' : name;
        const number = (labels.get(label) ?? 0) + 1;
        labels.set(label, number);
        return { id, label: number > 1 ? label + ' · ' + number : label };
      });
      search.hidden = options.length < 10;
      if (!options.length) picker.open = true;
      renderOptions();
      renderSelection();
    } catch (error) {
      if (signal.aborted) return;
      feedback.className = 'error';
      feedback.textContent = 'Could not load Jira statuses. ' + error.message;
      retry.hidden = false;
      picker.open = true;
    } finally { pending = false; }
  }
  picker.addEventListener('toggle', () => { if (picker.open && retry.hidden) void populate(); }, { signal });
  search.addEventListener('input', renderOptions, { signal });
  return { picker, names, chosen, populate, renderSelection };
}

function editor({ element, api, signal, scope, saved, manual }) {
  const destination = node('p', 'Jira site: ' + scope.site + ' · ' + scope.projectKey, 'muted');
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
  jql.value = saved?.jql || '';
  const byQuery = node('div');
  const byStatus = node('div');
  const selection = node('p', '', 'muted');
  const feedback = node('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  const fields = node('fieldset', '', 'jira-additional-fields');
  const advanced = node('details', '', 'summary-instructions jira-advanced');
  const advancedBody = node('div', '', 'summary-instructions-body');
  advanced.append(node('summary', 'Advanced settings'), advancedBody);
  const use = node('div', '', 'jira-consumers');
  use.append(summary.element, insights.element,
    node('p', 'The selected AI operations may send issue details to their configured providers.', 'muted'));

  const project = (action, config) => api(path(scope.localProjectId), 'POST',
    { action, config, formVersion: scope.projectForm ?? scope.formVersion }, signal);
  const statuses = statusPicker({ saved, signal, change, load: () => project('statuses') });
  byStatus.append(statuses.picker, statuses.names);

  function change() {
    byStatus.hidden = mode.value !== 'statuses';
    byQuery.hidden = !byStatus.hidden;
    const count = statuses.chosen.size;
    selection.textContent = [
      byStatus.hidden ? 'Custom JQL' : count ? count + (count === 1 ? ' status' : ' statuses') : '',
      consumers({ summary: summary.input.checked, insights: insights.input.checked }),
    ].filter(Boolean).join(' · ');
  }
  function value() {
    if (!summary.input.checked && !insights.input.checked) {
      if (advancedBody.contains(use)) advanced.open = true;
      throw Error('Choose Meeting Summary, Issue Insights or both.');
    }
    if (mode.value === 'statuses' && (!statuses.chosen.size || statuses.chosen.size > 100)) {
      statuses.picker.open = true;
      throw Error('Select between 1 and 100 Jira statuses.');
    }
    if (mode.value === 'jql' && !jql.value.trim()) throw Error('Enter a JQL condition.');
    return { enabled: true, scopeVersion: scope.scopeVersion, summary: summary.input.checked,
      insights: insights.input.checked, mode: mode.value,
      ...(mode.value === 'statuses' ? { statusIds: [...statuses.chosen] } : { jql: jql.value.trim() }) };
  }
  async function run(action) {
    if (signal.aborted || fields.disabled) return;
    fields.disabled = true;
    feedback.className = 'muted';
    feedback.textContent = '';
    try { await action(); }
    catch (error) {
      if (!signal.aborted) {
        feedback.className = 'error';
        feedback.textContent = error.message;
      }
    } finally { fields.disabled = false; }
  }
  const check = button('Check query', () => run(async () => {
    const result = await project('check', value());
    feedback.textContent = result.matches ? 'Query accepted. Matching issues found.' : 'Query accepted. No matches found.';
    if (result.warnings.length) feedback.textContent += ' Jira returned limited results.';
  }));
  byQuery.append(jql, node('p', 'Queries are restricted to the linked project.', 'muted'), check);
  advancedBody.append(mode, byQuery);
  if (saved) advancedBody.append(use);
  fields.append(destination, byStatus, selection);
  if (!saved) fields.append(use);
  fields.append(advanced);
  if (manual) {
    const warning = 'This will load issues from Jira as they are now. The original meeting context will be preserved.';
    fields.append(node('p', warning, 'muted'), button('Fetch current issues', () => run(async () => {
      const config = value();
      if (scope.manual && !window.confirm('Replace the previous manual list from ' + scope.site + '? ' + warning)) return;
      feedback.textContent = 'Fetching current issues…';
      await manual(config);
    })));
  }
  fields.append(feedback);
  fields.addEventListener('input', () => { feedback.textContent = ''; change(); }, { signal });
  mode.addEventListener('change', () => {
    if (mode.value === 'statuses') void statuses.populate();
  }, { signal });
  element.append(fields);
  statuses.renderSelection();
  return { value, loadStatuses(open = false) {
    if (mode.value !== 'statuses') return;
    if (open && !statuses.chosen.size) statuses.picker.open = true;
    return statuses.populate();
  } };
}

export async function mountSchedule({ element, api, signal, projectId, saved, loadStatuses }) {
  if (!projectId) throw Error('Choose a project linked to Jira.');
  const scope = await api(path(projectId), 'GET', undefined, signal);
  if (signal.aborted) return;
  const sameScope = saved?.scopeVersion === scope.scopeVersion;
  element.replaceChildren();
  if (saved && !sameScope)
    element.append(node('p', 'The Jira site, account or project link changed. Choose a new filter before saving.', 'muted'));
  const form = editor({ element, api, signal, scope, saved: sameScope ? saved : undefined });
  if (loadStatuses) void form.loadStatuses(true);
  return form;
}

export function mountAdditionalSettings({ element, api, signal, scope, post, update }) {
  element.replaceChildren();
  const feedback = node('p', '', 'muted');
  feedback.setAttribute('role', 'status');
  if (!scope.canFetch) {
    element.append(node('p', 'You can load current issues after recording and processing finish.', 'muted'));
    return;
  }
  const other = scope.selected === 'manual' ? 'start' : 'manual';
  if (scope[other]) {
    const select = button(other === 'start' ? 'Use issues from meeting start' : 'Use manually updated issues', async () => {
      if (select.disabled) return;
      select.disabled = true;
      try { update(await post({ action: 'select', selected: other })); }
      catch (error) {
        feedback.className = 'error';
        feedback.textContent = error.message;
      } finally { select.disabled = false; }
    });
    element.append(select);
  }
  const saved = scope.selected === 'manual' ? scope.manualFilter : scope.startFilter;
  if (!scope.selected && scope.startFilter)
    element.append(node('p', 'The filter saved at meeting start is selected below. A new fetch reads current Jira data.', 'muted'));
  else if (!saved)
    element.append(node('p', 'Choose a filter for this meeting. The current schedule filter is not applied here.', 'muted'));
  const form = editor({ element, api, signal, scope, saved, manual: async config => {
    const { review } = await post({ action: 'review', config });
    update(await post({ action: 'fetch', config, review }));
  } });
  void form.loadStatuses();
  element.append(feedback);
}
