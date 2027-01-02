import { consumers, mountAdditionalSettings } from './additional';
export { mountSchedule } from './additional';
import { mountIssueUpdates } from './issue-updates';

const endpoint = '/api/plugins/jira/';

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function field(title, type, maxLength, autocomplete) {
  const label = node('label', title);
  const input = node('input');
  Object.assign(input, { type, maxLength, autocomplete });
  label.append(input);
  return { label, input };
}

function status() {
  const element = node('p', '', 'muted');
  element.setAttribute('role', 'status');
  return element;
}

export async function mountSettings({ element, api, signal }) {
  const connection = await api(endpoint + 'connection', 'GET', undefined, signal);
  if (signal.aborted) return;
  const form = node('form', '', 'settings-form jira-settings');
  const base = field('Jira site URL', 'url', 2048, 'url');
  const email = field('Atlassian email', 'email', 254, 'username');
  const token = field('API token', 'password', 4096, 'new-password');
  base.input.placeholder = 'https://your-site.atlassian.net';
  base.input.required = email.input.required = true;
  const save = node('button', 'Save connection');
  save.type = 'submit';
  const check = node('button', 'Test connection', 'secondary');
  check.type = 'button';
  const feedback = status();
  const actions = node('div', '', 'actions');
  actions.append(save, check);
  form.append(base.label, email.label, token.label, actions, feedback);
  element.append(form);

  let configured = false;
  function showConnection(data) {
    configured = data.configured;
    base.input.value = data.baseUrl;
    email.input.value = data.email;
    token.input.value = '';
    token.input.placeholder = configured ? 'Saved for this site and account' : '';
    token.input.required = !configured;
    check.disabled = !configured;
  }
  showConnection(connection);

  async function run(action) {
    if (save.disabled || signal.aborted) return;
    for (const control of form.elements) control.disabled = true;
    feedback.textContent = '';
    try {
      const result = await action();
      if (signal.aborted) return;
      feedback.className = result.valid ? 'muted' : 'error';
      feedback.textContent = result.message;
    } catch (error) {
      if (!signal.aborted) {
        feedback.className = 'error';
        feedback.textContent = error.message;
      }
    } finally {
      if (!signal.aborted) {
        for (const control of form.elements) control.disabled = false;
        check.disabled = !configured;
      }
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    void run(async () => {
      const result = await api(endpoint + 'connection', 'PUT', {
        baseUrl: base.input.value, email: email.input.value, apiToken: token.input.value,
      }, signal);
      if (!signal.aborted && result.valid) showConnection(result);
      return result.valid ? { ...result, message: 'Connection settings saved.' } : result;
    });
  }, { signal });
  check.addEventListener('click', () => {
    void run(() => api(endpoint + 'test-connection', 'POST', {}, signal));
  }, { signal });
}

function settingsLink() {
  const link = node('a', 'Configure Jira in Settings');
  link.href = '#settings/jira';
  return link;
}

export async function mountProject({ element, projectId, api, signal }) {
  const path = '/api/projects/' + encodeURIComponent(projectId) + '/jira';
  const binding = await api(path, 'GET', undefined, signal);
  if (signal.aborted) return;
  if (!binding.configured) {
    element.replaceChildren(settingsLink());
    return;
  }

  let linked = binding.project;
  let busy = false;
  const form = node('form', '', 'settings-form');
  const key = field('Jira project key', 'text', 128, 'off');
  key.input.required = true;
  key.input.placeholder = 'PIM';
  key.input.value = linked?.key ?? '';
  const save = node('button', 'Save project link');
  save.type = 'submit';
  const load = node('button', 'Load statuses', 'secondary');
  load.type = 'button';
  const actions = node('div', '', 'actions');
  actions.append(save, load);
  const projectName = node('p');
  const feedback = status();
  const results = node('div');
  form.append(key.label, actions);
  element.replaceChildren(form, projectName, feedback, results);

  function updateControls() {
    const draft = key.input.value.trim().toUpperCase();
    key.input.disabled = busy;
    save.disabled = busy || !draft || draft === linked?.key;
    load.disabled = busy || !linked || draft !== linked.key;
    projectName.hidden = !linked;
    projectName.textContent = linked ? linked.name + ' (' + linked.key + ')' : '';
  }
  updateControls();

  async function run(pending, action) {
    if (busy || signal.aborted) return;
    busy = true;
    updateControls();
    feedback.className = 'muted';
    feedback.textContent = pending;
    try {
      await action();
    } catch (error) {
      if (!signal.aborted) {
        feedback.className = 'error';
        feedback.textContent = error.message;
      }
    } finally {
      busy = false;
      if (!signal.aborted) updateControls();
    }
  }

  key.input.addEventListener('input', updateControls, { signal });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (save.disabled) return;
    void run('Checking Jira project…', async () => {
      const data = await api(path, 'PUT', { key: key.input.value }, signal);
      if (signal.aborted) return;
      linked = data.project;
      key.input.value = linked.key;
      results.replaceChildren();
      feedback.textContent = 'Project link saved.';
    });
  }, { signal });
  load.addEventListener('click', () => {
    void run('Loading statuses…', async () => {
      results.replaceChildren();
      const { issueTypes } = await api(path + '/statuses', 'POST', { revision: linked.revision }, signal);
      if (signal.aborted) return;
      const groups = issueTypes.map(type => {
        const group = node('section');
        const list = node('ul');
        list.append(...type.statuses.map(name => node('li', name)));
        group.append(node('h3', type.name), type.statuses.length ? list : node('p', 'No statuses available.', 'muted'));
        return group;
      });
      results.replaceChildren(...(groups.length ? [node('h2', 'Project statuses'), ...groups] : []));
      feedback.textContent = groups.length ? '' : 'Jira returned no issue types for this project.';
    });
  }, { signal });
}

const sourceNames = {
  transcript: 'Transcript',
  'ai-screen-analysis': 'Screen analysis',
  'screen-ocr': 'Screen OCR',
  additional: 'Additional issues',
};
const sourceOrder = Object.keys(sourceNames);
const countIssues = count => count + (count === 1 ? ' issue' : ' issues');

function issueItem({ issue, sources }) {
  const item = node('li');
  const link = node('a', issue.key);
  link.href = issue.url;
  const tags = node('span', sources.map(source => sourceNames[source] ?? source).join(' · '), 'muted jira-issue-origin');
  item.append(link, node('strong', issue.summary), node('span', issue.status || 'Status unavailable', 'muted'), tags);
  if (issue.description) {
    const details = node('details');
    details.append(node('summary', 'Description'), node('p', issue.description));
    item.append(details);
  }
  return item;
}

export function mount({ element, meetingId, api, signal, tabId }) {
  if (tabId === 'prepare-updates') return mountIssueUpdates({ element, meetingId, api, signal });
  const query = '?meetingId=' + encodeURIComponent(meetingId);
  const meetingPath = '/api/sessions/' + encodeURIComponent(meetingId);
  const issuesPath = endpoint + 'issue-sources' + query;
  const additionalPath = endpoint + 'additional' + query;
  element.classList.add('jira-meeting');
  const rows = node('dl', '', 'jira-source-rows');
  const fetchButton = node('button', 'Fetch issues');
  fetchButton.type = 'button';
  const settingsButton = node('button', 'Settings', 'secondary');
  settingsButton.type = 'button';
  settingsButton.setAttribute('aria-expanded', 'false');
  settingsButton.setAttribute('aria-controls', 'jira-meeting-settings');
  const actions = node('div', '', 'jira-fetch-actions');
  const configure = settingsLink();
  actions.append(fetchButton, settingsButton, configure);
  const feedback = status();
  const destination = node('p', '', 'muted jira-destination');
  const form = node('div', '', 'jira-additional jira-meeting-settings');
  form.id = 'jira-meeting-settings';
  form.hidden = true;
  const referencesHeading = node('h4');
  const references = node('ul', '', 'jira-issues');
  const candidates = node('details', '', 'jira-candidates');
  const candidatesHeading = node('summary');
  const candidatesList = node('ul', '', 'jira-issues');
  candidates.append(candidatesHeading, candidatesList);
  element.append(node('h3', 'Jira issues'), rows, destination, actions, feedback, form, referencesHeading, references, candidates);

  let timer, automation, data, scope, listed, rowsKey, operation, settingsRequest;
  let polling = false, additionalPending = false, additionalError = '', problem = '', revision = 0;
  const outcomes = new Map();
  const workflowActive = () => ['queued', 'running'].includes(automation?.status);
  const sources = () => (data?.sources ?? []).slice().sort((a, b) => sourceOrder.indexOf(a.id) - sourceOrder.indexOf(b.id));
  const fetchable = () => sources().filter(source => source.formVersion);
  const busy = () => !!operation || additionalPending || data?.running || workflowActive();

  function sourceState(source) {
    if (operation?.has(source.id) || source.id === 'screen-ocr' && workflowActive() && automation.currentStep === 'jira:issues')
      return 'Loading…';
    const count = source.result?.issues.length ?? 0;
    const detected = source.detected;
    const unavailable = outcomes.get(source.id)?.unavailable ?? source.result?.unavailable ?? [];
    const error = outcomes.get(source.id)?.error ?? source.error;
    if (error || unavailable.length && unavailable.length === detected)
      return 'Could not load issues' + (count ? ' · ' + countIssues(count) + ' kept' : '');
    if (unavailable.length && count === detected) return countIssues(count) + ' kept · Refresh incomplete';
    if (source.result) return count < detected ? count + ' of ' + detected + ' issues loaded' : countIssues(count) + ' loaded';
    return detected ? countIssues(detected) + ' detected' : 'No issue references found';
  }

  function renderRows() {
    const entries = sources().map(source => [
      sourceNames[source.id] ?? source.title, sourceState(source),
      source.id === 'transcript' && !source.detected ? source.hint : undefined,
    ]);
    if (scope) {
      const selected = scope[scope.selected];
      let copy = 'Not configured';
      if (additionalPending || scope.status === 'Fetching') copy = 'Loading…';
      else if (selected) {
        copy = (scope.issues.length < selected.count ? 'Saved issues unavailable' : countIssues(selected.count) + ' loaded') +
          ' · ' + (scope.selected === 'start' ? 'Loaded at meeting start' : 'Updated manually') +
          (selected.status === 'Partial' ? ' · Partial list' : '') +
          (scope.error ? ' · Last fetch failed' : '');
      } else if (scope.error) copy = 'Could not load issues';
      else if (scope.startFilter) copy = 'Filter saved · No issues loaded';
      entries.push(['Additional issues', copy, selected ?
        new Date(selected.receivedAt).toLocaleString() + ' · ' + consumers(selected) : undefined]);
    }
    const key = JSON.stringify(entries);
    if (key === rowsKey) return;
    rowsKey = key;
    rows.replaceChildren(...entries.map(([title, copy, hint]) => {
      const group = node('div');
      const value = node('dd', copy);
      if (hint) value.append(node('small', hint, 'muted'));
      group.append(node('dt', title), value);
      return group;
    }));
  }

  function renderIssues() {
    const unique = new Map();
    function add(issue, source) {
      const entry = unique.get(issue.url);
      if (entry) entry.sources.add(source);
      else unique.set(issue.url, { issue, sources: new Set([source]) });
    }
    for (const source of sources()) {
      for (const issue of source.result?.issues ?? []) add(issue, source.id);
    }
    for (const issue of scope?.issues ?? []) add(issue, 'additional');
    const referenced = [], additional = [];
    for (const entry of unique.values()) {
      const sources = [...entry.sources];
      const issue = sources.length > 1 ? { ...entry.issue, key: entry.issue.url.split('/').at(-1) } : entry.issue;
      (sources[0] === 'additional' ? additional : referenced).push({ issue, sources });
    }
    const key = JSON.stringify([referenced, additional]);
    if (key === listed) return;
    listed = key;
    referencesHeading.hidden = !referenced.length;
    referencesHeading.textContent = 'Referenced issues (' + referenced.length + ')';
    references.replaceChildren(...referenced.map(issueItem));
    candidates.hidden = !additional.length;
    candidatesHeading.textContent = 'Additional issues (' + additional.length + ')';
    candidatesList.replaceChildren(...additional.map(issueItem));
  }

  function render() {
    renderRows();
    renderIssues();
    const configured = data?.configured;
    fetchButton.hidden = configured === false || !fetchable().length;
    fetchButton.disabled = busy();
    configure.hidden = configured !== false;
    settingsButton.hidden = !configured || !scope && !additionalError && !fetchable().length;
    settingsButton.disabled = busy();
    destination.textContent = data?.destination && fetchable().length ? 'Issue keys will be sent to ' + data.destination : '';
    feedback.className = problem ? 'error' : 'muted';
    feedback.textContent = operation ? 'Fetching Jira issues…' : problem ||
      (!data ? 'Loading Jira sources…' : configured && !data.sources.length && !scope?.selected ?
        'Transcribe the meeting or analyze screenshots to find Jira issue references.' : '');
  }

  function showSettings() {
    settingsRequest?.abort();
    settingsRequest = new AbortController();
    const local = AbortSignal.any([signal, settingsRequest.signal]);
    form.replaceChildren();
    const sourceDetails = node('details', '', 'jira-source-settings');
    sourceDetails.append(node('summary', 'Issue references'));
    for (const source of fetchable()) {
      const group = node('div');
      const title = sourceNames[source.id] ?? source.title;
      const button = node('button', 'Fetch from ' + title.toLowerCase(), 'secondary');
      button.type = 'button';
      button.addEventListener('click', () => {
        const current = fetchable().find(item => item.id === source.id);
        if (current?.formVersion === source.formVersion) void fetchIssues([source]);
        else {
          problem = 'The Jira source changed. Reopen Settings to review the issue keys.';
          render();
        }
      }, { signal: local });
      group.append(node('p', title + ' · ' + source.keys.join(', '), 'muted'), button);
      sourceDetails.append(group);
    }
    if (fetchable().length) form.append(sourceDetails);
    if (!scope) {
      if (additionalError) form.append(node('p', additionalError, 'muted'));
      return;
    }
    const additional = node('div');
    form.append(node('h4', 'Additional issues'), additional);
    const reviewedScope = scope;
    mountAdditionalSettings({ element: additional, api, signal: local, scope: reviewedScope,
      async post(input) {
        const sending = input.action === 'fetch' || input.action === 'select';
        if (sending) {
          revision++;
          additionalPending = true;
          render();
        }
        try { return await api(additionalPath, 'POST', { ...input, formVersion: reviewedScope.formVersion }, local); }
        catch (error) {
          // Keep the draft available. A changed destination must be opened and reviewed again.
          if (!local.aborted && error.status === 409) {
            try {
              const fresh = await api(additionalPath, 'GET', undefined, local);
              if (!local.aborted) scope = fresh;
            } catch { /* Keep the server's original error. */ }
            throw Error(error.message + ' Close and reopen Settings to review the latest Jira context.');
          }
          throw error;
        } finally {
          additionalPending = false;
          if (!local.aborted) render();
        }
      },
      update(next) {
        scope = next;
        render();
        showSettings();
      },
    });
  }

  async function fetchIssues(selections) {
    if (busy() || !selections.length || signal.aborted) return;
    revision++;
    operation = new Set(selections.map(source => source.id));
    problem = '';
    render();
    try {
      const { outcomes: result } = await api(endpoint + 'fetch-issue-sources' + query, 'POST', {
        selections: selections.map(({ id, formVersion }) => ({ source: id, formVersion })),
      }, signal);
      data = await api(issuesPath, 'GET', undefined, signal);
      for (const outcome of result) outcomes.set(outcome.source, outcome);
    } catch (error) {
      if (!signal.aborted) problem = error.message;
    } finally {
      operation = undefined;
      if (!signal.aborted) render();
    }
  }

  async function refresh() {
    if (signal.aborted || document.hidden || polling) return;
    clearTimeout(timer);
    polling = true;
    const current = revision;
    try {
      if (operation || additionalPending) return;
      const next = await api(issuesPath, 'GET', undefined, signal);
      if (signal.aborted || current !== revision) return;
      if (next.destination !== data?.destination) outcomes.clear();
      for (const source of next.sources) {
        const previous = data?.sources.find(item => item.id === source.id);
        if (previous?.formVersion !== source.formVersion || JSON.stringify(previous?.result) !== JSON.stringify(source.result))
          outcomes.delete(source.id);
      }
      data = next;
      if (!automation || workflowActive()) {
        const meeting = await api(meetingPath, 'GET', undefined, signal);
        if (signal.aborted) return;
        automation = meeting.automation ?? {};
      }
      // Read the saved additional context locally. Opening the tab never triggers a Jira fetch.
      const additional = await api(additionalPath, 'GET', undefined, signal).then(
        value => ({ value }), error => ({ error: error.message }));
      if (signal.aborted || current !== revision) return;
      scope = additional.value;
      additionalError = additional.error ?? '';
      if (form.querySelector('h4') && !scope && !form.hidden) showSettings();
      render();
    } catch (error) {
      if (!signal.aborted && current === revision) {
        problem = error.message;
        render();
      }
    } finally {
      polling = false;
      if (!signal.aborted && !document.hidden) timer = setTimeout(refresh, 1500);
    }
  }

  settingsButton.addEventListener('click', () => {
    form.hidden = !form.hidden;
    settingsButton.setAttribute('aria-expanded', String(!form.hidden));
    if (form.hidden) settingsRequest?.abort();
    else showSettings();
  }, { signal });
  fetchButton.addEventListener('click', () => void fetchIssues(fetchable()), { signal });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else void refresh();
  }, { signal });
  render();
  void refresh();
  return () => {
    clearTimeout(timer);
    element.classList.remove('jira-meeting');
  };
}
