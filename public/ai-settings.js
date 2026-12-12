(() => {
  const el = name => document.getElementById('ai-' + name);
  const names = { openai: 'OpenAI', zai: 'z.ai' };
  const suggestions = { openai: ['gpt-4.1','gpt-4.1-mini','gpt-4.1-nano','gpt-5','gpt-5-mini','gpt-5-nano'], zai: ['glm-5.4','glm-5.3','glm-5.3-flash','glm-5.3-flashx','glm-5.2','glm-5.1','glm-5','glm-4.7','glm-4.7-flash','glm-4.7-flashx','glm-4.6v-flash','glm-4.6v-flashx'] };
  let saved = null, loaded = false, busy = false;
  let compatibleNames = new Map();
  const field = (provider, name) => el(provider + '-' + name);
  const providerName = id => names[id] || compatibleNames.get(id) || 'Unavailable provider';
  const savedModels = settings => Object.entries(settings.providers)
    .filter(([id]) => !Object.hasOwn(names, id)).map(([id, options]) => ({ id, name: options.name }));
  function providerOptions(models, selected = el('provider').value) {
    compatibleNames = new Map(models.map(({ id, name }) => [id, name]));
    const select = el('provider');
    const option = ([id, name]) => new Option(name, id);
    select.replaceChildren(...Object.entries(names).map(option));
    if (compatibleNames.size) {
      const group = document.createElement('optgroup');
      group.label = 'OpenAI-compatible models';
      group.append(...Array.from(compatibleNames, option));
      select.append(group);
    }
    select.value = Object.hasOwn(names, selected) || compatibleNames.has(selected) ? selected : saved.provider;
  }
  function syncPreset() {
    const model = field('zai','model').value.trim();
    field('zai','preset').value = suggestions.zai.includes(model) ? model : '';
  }
  async function request(method = 'GET', body, suffix = '') {
    const response = await fetch('/api/settings/ai' + suffix, {
      method, headers: { 'Content-Type':'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'Could not update AI settings.');
    return value;
  }
  function feedback(provider, message = '', error = false) {
    const target = provider ? field(provider,'feedback') : el('feedback');
    target.textContent = message; target.className = error ? 'error' : 'muted';
  }
  function mask(provider) {
    field(provider,'key').type = 'password'; field(provider,'toggle').textContent = 'Show key'; field(provider,'toggle').setAttribute('aria-pressed','false');
  }
  const requests = new Map();
  async function updateEfforts(provider, selected = field(provider,'effort').value) {
    const model = field(provider,'model').value.trim(), select = field(provider,'effort');
    requests.get(provider)?.abort();
    const request = new AbortController();
    requests.set(provider, request);
    select.replaceChildren();
    controls();
    if (!model) return;
    try {
      const query = new URLSearchParams({provider, model});
      const response = await fetch('/api/schedules/summary-model-efforts?' + query, {signal:request.signal});
      const data = await response.json();
      if (request.signal.aborted) return;
      if (!response.ok) throw new Error(data.error);
      select.replaceChildren(...data.efforts.map(value => new Option(
        value === 'default' ? 'Model default' : value[0].toUpperCase() + value.slice(1), value)));
      if (data.efforts.includes(selected)) select.value = selected;
      else if (selected) feedback(provider,'The previous effort is unavailable for this model. Review the selection before saving.',true);
    } catch (error) {
      if (!request.signal.aborted) feedback(provider,error.message || 'Could not load reasoning options. Check the model ID.',true);
    } finally { controls(); }
  }
  function loadEfforts() {
    if (!loaded || location.hash !== '#settings/ai') return;
    for (const provider of Object.keys(names)) {
      if (!requests.has(provider)) void updateEfforts(provider, saved.providers[provider].effort);
    }
  }
  window.addEventListener('hashchange',loadEfforts);
  function controls() {
    el('provider').disabled = busy || !loaded; el('apply-provider').disabled = busy || !loaded || !el('provider').value;
    el('reload').disabled = busy;
    field('zai','preset').disabled = busy || !loaded;
    for (const provider of Object.keys(names)) {
      for (const name of ['key','toggle','model']) field(provider,name).disabled = busy || !loaded;
      field(provider,'effort').disabled = field(provider,'save').disabled = busy || !loaded || !field(provider,'effort').value;
      field(provider,'check').disabled = busy || !loaded || (!field(provider,'key').value.trim() && !saved?.providers[provider].configured);
      field(provider,'remove').disabled = busy || !loaded || !saved?.providers[provider].configured;
    }
  }
  function status() {
    el('active').textContent = 'Active summary provider: ' + providerName(saved.provider) + '. Applies to new summary jobs.';
    for (const provider of Object.keys(names)) field(provider,'status').textContent =
      (saved.provider === provider ? 'Active for summaries. ' : '') + (saved.providers[provider].configured ? 'API key saved. Connection has not been checked.' : 'No API key saved.');
  }
  async function load() {
    busy = true; controls(); feedback(null);
    try {
      const value = await request(); saved = value; loaded = true;
      providerOptions(savedModels(saved), saved.provider);
      for (const provider of Object.keys(names)) {
        field(provider,'model').value = saved.providers[provider].model;
        requests.get(provider)?.abort();
        requests.delete(provider);
        field(provider,'key').value = ''; mask(provider); feedback(provider);
      }
      loadEfforts(); syncPreset(); status(); el('reload').hidden = true;
    } catch(error) {
      loaded = false; el('active').textContent = 'AI settings unavailable.'; feedback(null,error.message,true); el('reload').hidden = false;
    } finally { busy = false; controls(); }
  }
  async function act(provider, action) {
    if (busy || !loaded || (action === 'save' && !field(provider,'effort').value)) return;
    const apiKey = field(provider,'key').value;
    busy = true; controls(); feedback(provider,action === 'check' ? 'Checking connection…' : 'Saving…');
    try {
      const value = await request(action === 'save' ? 'PUT' : action === 'remove' ? 'DELETE' : 'POST',
        { provider, ...(action === 'save' ? { model:field(provider,'model').value.trim(), effort:field(provider,'effort').value, activate:false } : {}),
          ...(action !== 'remove' && apiKey ? { apiKey } : {}) }, action === 'check' ? '/check' : '');
      if (action === 'check') {
        feedback(provider,(apiKey ? 'Entered key: ' : 'Saved key: ') + value.message,!value.valid);
        if (value.valid && !apiKey) field(provider,'status').textContent = (saved.provider === provider ? 'Active for summaries. ' : '') + 'API key saved. Connection verified.';
      } else {
        saved = value; field(provider,'key').value = ''; mask(provider);
        if (action === 'save') { field(provider,'model').value = saved.providers[provider].model; field(provider,'effort').value = saved.providers[provider].effort; }
        syncPreset(); status(); feedback(provider,action === 'save' ? 'Settings saved. Summary provider unchanged.' : 'API key removed. Model preferences were kept.');
      }
    } catch(error) { feedback(provider,error.message,true); }
    finally { busy = false; controls(); }
  }
  for (const provider of Object.keys(names)) {
    field(provider,'models').replaceChildren(...suggestions[provider].map(value => { const option = document.createElement('option'); option.value = value; return option; }));
    field(provider,'model').addEventListener('input',() => void updateEfforts(provider));
    field(provider,'form').addEventListener('submit',event => { event.preventDefault(); void act(provider,'save'); });
    field(provider,'check').addEventListener('click',() => { void act(provider,'check'); });
    field(provider,'remove').addEventListener('click',() => { void act(provider,'remove'); });
    for (const name of ['key','model','effort']) field(provider,name).addEventListener('input',() => { feedback(provider); controls(); if (loaded) field(provider,'status').textContent = (saved.providers[provider].configured ? 'API key saved. ' : 'No API key saved. ') + 'Unsaved changes.'; });
    field(provider,'toggle').addEventListener('click',() => {
      const show = field(provider,'key').type === 'password'; field(provider,'key').type = show ? 'text' : 'password';
      field(provider,'toggle').textContent = show ? 'Hide key' : 'Show key'; field(provider,'toggle').setAttribute('aria-pressed',String(show));
    });
  }
  field('zai','preset').replaceChildren(...['',...suggestions.zai].map(value => {
    const option = document.createElement('option'); option.value = value; option.textContent = value || 'Custom model ID'; return option;
  }));
  field('zai','preset').addEventListener('change',() => {
    const model = field('zai','model');
    if (field('zai','preset').value) { model.value = field('zai','preset').value; model.dispatchEvent(new Event('input')); }
    else { model.focus(); model.select(); }
  });
  field('zai','model').addEventListener('input',syncPreset);
  el('provider-form').addEventListener('submit',async event => {
    event.preventDefault(); if (busy || !loaded) return;
    const provider = el('provider').value; busy = true; controls(); feedback(null,'Applying provider…');
    try { saved = await request('PUT',{provider},'/provider'); providerOptions(savedModels(saved), saved.provider); status(); feedback(null,'Summary provider updated.'); }
    catch(error) { feedback(null,error.message,true); }
    finally { busy = false; controls(); }
  });
  el('provider').addEventListener('change', controls);
  window.addEventListener('compatible-models-changed', event => {
    if (!loaded) return;
    providerOptions(event.detail);
    status();
    controls();
  });
  el('reload').addEventListener('click',load);
  void load();
})();
