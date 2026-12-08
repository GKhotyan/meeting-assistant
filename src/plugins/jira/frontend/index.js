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

function issueItem(issue) {
  const item = node('li');
  const link = node('a', issue.key);
  link.href = issue.url;
  item.append(link, node('strong', issue.summary), node('span', issue.status || 'Status unavailable', 'muted'));
  if (issue.description) {
    const details = node('details');
    details.append(node('summary', 'Description'), node('p', issue.description));
    item.append(details);
  }
  return item;
}

export function mount({ element, meetingId, api, signal }) {
  const meetingPath = '/api/sessions/' + encodeURIComponent(meetingId);
  const issuesPath = endpoint + 'issues?meetingId=' + encodeURIComponent(meetingId);
  const button = node('button', 'Fetch issues');
  button.type = 'button';
  button.disabled = true;
  const feedback = status();
  const message = node('span');
  const dots = node('span', '…', 'jira-progress-dots');
  dots.hidden = true;
  dots.setAttribute('aria-hidden', 'true');
  feedback.append(message, dots);
  const actions = node('div', '', 'jira-fetch-actions');
  const configure = settingsLink();
  configure.hidden = true;
  actions.append(button, feedback, configure);
  const results = node('ul', '', 'jira-issues');
  element.append(actions, results);

  let timer, automation, result, resultKey, error = '', pollError = '';
  let loaded = false, configured = true, running = false, submitting = false;
  let checkedMeeting = false, restored = false, action = 0;
  const workflowActive = () => ['queued', 'running'].includes(automation?.status);

  function render() {
    const fetching = submitting || running || (workflowActive() && automation.currentStep === 'jira:issues');
    const waiting = workflowActive() && !result;
    const unavailable = result?.unavailable ?? [];
    const issueCount = result?.issues.length ?? 0;
    const workflowError = !result && automation?.currentStep === 'jira:issues' &&
      ['failed', 'interrupted'].includes(automation.status) ? automation.error : '';
    const problem = error || pollError || (unavailable.length ? 'Unavailable issues: ' + unavailable.join(', ') : '') || workflowError;
    const copy = fetching ? 'Fetching Jira issues' : waiting ? 'Waiting for meeting automation' :
      problem || (!loaded ? 'Loading Jira status' : !configured ? '' :
        result ? (issueCount === 1 ? '1 Jira issue loaded.' : issueCount ? issueCount + ' Jira issues loaded.' :
          'No confirmed Jira issues in this meeting.') : 'No Jira issues loaded yet.');
    button.disabled = !loaded || !configured || fetching || workflowActive();
    button.hidden = !configured;
    configure.hidden = configured;
    dots.hidden = !fetching && !waiting && loaded;
    feedback.hidden = !copy;
    feedback.className = !fetching && !waiting && problem ? 'error' : 'muted';
    if (message.textContent !== copy) message.textContent = copy;

    const nextKey = JSON.stringify(result?.issues);
    if (nextKey !== resultKey) {
      resultKey = nextKey;
      results.replaceChildren(...(result?.issues ?? []).map(issueItem));
    }
  }

  async function fetchIssues() {
    if (button.disabled) return;
    action++;
    submitting = true;
    error = '';
    render();
    try {
      const data = await api(issuesPath, 'POST', {}, signal);
      if (signal.aborted) return;
      configured = data.configured;
      if (result?.issues.length && !data.issues.length && data.unavailable.length)
        error = 'Unavailable issues: ' + data.unavailable.join(', ');
      else result = configured ? data : undefined;
    } catch (failure) {
      if (!signal.aborted) error = failure.message;
    } finally {
      submitting = false;
      if (!signal.aborted) render();
    }
  }

  async function refresh() {
    const current = action;
    try {
      if (submitting) return;
      if (!checkedMeeting || workflowActive()) {
        const meeting = await api(meetingPath, 'GET', undefined, signal);
        if (signal.aborted) return;
        checkedMeeting = true;
        automation = meeting.automation;
      }
      const data = await api(issuesPath, 'GET', undefined, signal);
      if (signal.aborted || current !== action) return;
      loaded = true;
      configured = data.configured;
      running = data.running;
      result = data.result;
      pollError = '';
      render();
      // Older completed workflows have summary context but no saved Jira list.
      if (!restored && !result && automation?.completed?.includes('jira:issues') && !button.disabled) {
        restored = true;
        await fetchIssues();
      }
    } catch (failure) {
      if (!signal.aborted && current === action) {
        pollError = failure.message;
        loaded = true;
        render();
      }
    } finally {
      if (!signal.aborted) timer = setTimeout(refresh, 1500);
    }
  }

  button.addEventListener('click', () => void fetchIssues(), { signal });
  render();
  void refresh();
  return () => clearTimeout(timer);
}
