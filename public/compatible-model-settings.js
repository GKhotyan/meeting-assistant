window.CompatibleModelSettings = (() => {
  const field = name => document.getElementById('compatible-model-' + name);
  const form = field('form');
  const add = field('add');
  const list = field('list');
  const endpoint = '/api/settings/ai/compatible-models';
  let models = [];
  let editing = null;
  let busy = false;
  let loaded = false;

  async function request(method, model, input, suffix = '') {
    const url = endpoint + (model ? '/' + encodeURIComponent(model.id) : '') + suffix;
    const response = await fetch(url, {
      method,
      ...(input === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }),
    });
    if (response.status === 204) return;
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'Could not update OpenAI-compatible models.');
    return value;
  }

  function status(message, error = false) {
    field('status').textContent = message;
    field('status').className = error ? 'error' : 'muted';
  }

  function controls() {
    add.disabled = !loaded || busy || !form.hidden;
    field('fields').disabled = busy;
    field('retry').disabled = busy;
    for (const button of list.querySelectorAll('button'))
      button.disabled = busy || !form.hidden;
  }

  function render() {
    list.replaceChildren(...models.map(model => {
      const row = field('row').content.firstElementChild.cloneNode(true);
      row.querySelector('h4').textContent = model.name;
      row.querySelector('.compatible-model-info').textContent = model.model + ' · ' + model.baseUrl;
      row.querySelector('.compatible-model-key-state').textContent = model.hasApiKey ? 'API key saved' : 'No API key';
      row.querySelector('[data-action="edit"]').addEventListener('click', () => openEditor(model));
      row.querySelector('[data-action="remove"]').addEventListener('click', () => void remove(model));
      return row;
    }));
    controls();
  }

  function openEditor(model) {
    form.reset();
    editing = model;
    field('form-title').textContent = model ? 'Edit model' : 'Add model';
    field('name').value = model?.name ?? '';
    field('url').value = model?.baseUrl ?? '';
    field('id').value = model?.model ?? '';
    field('key-help').textContent = model?.hasApiKey
      ? 'Leave empty to keep the saved key for this URL. A different URL requires a new key.'
      : 'API keys are encrypted on this server.';
    field('clear-label').hidden = !model?.hasApiKey;
    field('key').disabled = false;
    form.hidden = false;
    controls();
    status('');
    field('name').focus();
  }

  function closeEditor() {
    form.reset();
    form.hidden = true;
    editing = null;
    controls();
  }

  async function load() {
    busy = true;
    controls();
    status('Loading models…');
    try {
      ({ models } = await request('GET'));
      loaded = true;
      field('retry').hidden = true;
      render();
      status(models.length ? '' : 'No OpenAI-compatible models added.');
    } catch (error) {
      status(error.message, true);
      field('retry').hidden = false;
    } finally {
      busy = false;
      controls();
    }
  }

  function connectionInput() {
    return {
      baseUrl: field('url').value,
      model: field('id').value,
      apiKey: field('clear').checked ? null : field('key').value,
    };
  }

  async function check() {
    if (busy || !field('url').reportValidity() || !field('id').reportValidity()) return;
    busy = true;
    controls();
    status('Checking connection…');
    try {
      const { valid, message } = await request('POST', editing, connectionInput(), '/check');
      status(message, !valid);
    } catch (error) {
      status(error.message, true);
    } finally {
      busy = false;
      controls();
      field('check').focus();
    }
  }

  async function save(event) {
    event.preventDefault();
    if (busy) return;
    busy = true;
    controls();
    status('Saving model…');
    try {
      const model = await request(editing ? 'PUT' : 'POST', editing, {
        name: field('name').value,
        ...connectionInput(),
      });
      models = editing ? models.map(item => item.id === model.id ? model : item) : [...models, model];
      window.dispatchEvent(new CustomEvent('compatible-models-changed', { detail: models }));
      closeEditor();
      render();
      status('Model saved.');
    } catch (error) {
      status(error.message, true);
    } finally {
      busy = false;
      controls();
      if (form.hidden) add.focus();
    }
  }

  async function remove(model) {
    if (busy || !window.confirm(`Remove “${model.name}” and its saved API key?`)) return;
    busy = true;
    controls();
    status('Removing model…');
    try {
      await request('DELETE', model, {});
      models = models.filter(item => item.id !== model.id);
      window.dispatchEvent(new CustomEvent('compatible-models-changed', { detail: models }));
      render();
      status(models.length ? 'Model removed.' : 'Model removed. No OpenAI-compatible models added.');
    } catch (error) {
      status(error.message, true);
    } finally {
      busy = false;
      controls();
      add.focus();
    }
  }

  add.addEventListener('click', () => openEditor(null));
  form.addEventListener('submit', event => void save(event));
  form.addEventListener('input', () => status(''));
  field('check').addEventListener('click', () => void check());
  field('cancel').addEventListener('click', () => {
    closeEditor();
    status(models.length ? '' : 'No OpenAI-compatible models added.');
    add.focus();
  });
  field('clear').addEventListener('change', event => { field('key').disabled = event.target.checked; });
  field('retry').addEventListener('click', () => void load());
  return {
    settingsVisible(visible) {
      if (visible && !loaded && !busy) void load();
    },
  };
})();
