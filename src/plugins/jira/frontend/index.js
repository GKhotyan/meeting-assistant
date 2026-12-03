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

export async function mount({ element, meetingId, api, signal }) {
  const connection = await api(endpoint + 'connection', 'GET', undefined, signal);
  if (signal.aborted) return;
  if (!connection.configured) {
    element.append(settingsLink());
    return;
  }

  const button = node('button', 'Fetch issues');
  button.type = 'button';
  const feedback = status();
  const results = node('ul', '', 'jira-issues');
  element.append(button, feedback, results);
  button.addEventListener('click', async () => {
    button.disabled = true;
    feedback.className = 'muted';
    feedback.textContent = 'Fetching issues…';
    results.replaceChildren();
    try {
      const data = await api(endpoint + 'issues?meetingId=' + encodeURIComponent(meetingId), 'POST', {}, signal);
      if (signal.aborted) return;
      if (!data.configured) {
        element.replaceChildren(settingsLink());
        return;
      }
      results.append(...data.issues.map(issueItem));
      feedback.textContent = data.unavailable.length ? 'Unavailable issues: ' + data.unavailable.join(', ') :
        data.issues.length ? '' : 'No confirmed Jira issues in this meeting.';
      feedback.className = data.unavailable.length ? 'error' : 'muted';
    } catch (error) {
      if (!signal.aborted) {
        feedback.className = 'error';
        feedback.textContent = error.message;
      }
    } finally {
      if (!signal.aborted) button.disabled = false;
    }
  }, { signal });
}
