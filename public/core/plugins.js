/* Only this host is loaded by the base UI. Plugin code is imported on an active tab. */
window.PluginUI = (() => {
  const loaders = {
    'transcript-statistics': () => import('/plugins/transcript-statistics.js'),
    'screen-ocr': () => import('/plugins/screen-ocr.js'),
    'ai-screen-analysis': () => import('/plugins/ai-screen-analysis.js'),
    jira: () => import('/plugins/jira.js'),
    'outgoing-webhooks': () => import('/plugins/outgoing-webhooks.js'),
  };
  let ready = false, catalog = [], signature = '', generation = 0, cleanup = null, abort = null, mounted = '';
  const pending = new Set();
  let settingsOpen = false, settingsAbort;
  const element = id => document.getElementById(id);
  const tabs = session => catalog.filter(p => p.status === 'active' && loaders[p.id]).flatMap(p => p.uiContributions
    .filter(c => c.type === 'meeting-tab')
    .map(c => ({ ...c, key: 'plugin-' + p.id + '-' + c.id, pluginId: p.id }))
    .filter(c => (!c.requiresRecordingFile ||
      session?.files.some(file => file.kind === c.requiresRecordingFile && file.status === 'ready')))
    .flatMap(c => {
      const available = !c.requiresMeetingData || session?.pluginTabs?.includes(c.key);
      return available || c.showWhenUnavailable ? [{ ...c, disabled: !available }] : [];
    }));
  function unmount() {
    generation++; mounted = ''; abort?.abort(); abort = null;
    try { cleanup?.(); } catch { /* Cleanup failure is local to the contribution. */ }
    cleanup = null;
  }
  function syncTabs(session) {
    const active = tabs(session);
    for (const node of document.querySelectorAll('[data-plugin-tab]')) {
      if (!active.some(t => t.key === node.dataset.pluginTab)) node.remove();
    }
    for (const tab of active) {
      const existing = element('meeting-tab-' + tab.key);
      if (existing) {
        existing.disabled = tab.disabled;
        continue;
      }
      const button = document.createElement('button');
      button.id = 'meeting-tab-' + tab.key; button.dataset.pluginTab = tab.key;
      button.disabled = tab.disabled;
      button.type = 'button'; button.textContent = tab.title; button.setAttribute('role', 'tab');
      button.setAttribute('aria-controls', 'meeting-panel-' + tab.key); button.setAttribute('aria-selected', 'false'); button.tabIndex = -1;
      button.addEventListener('click', () => {
        const match = /^#meeting\/([a-zA-Z0-9-]+)\//.exec(location.hash);
        if (match) location.hash = 'meeting/' + match[1] + '/' + tab.key + Projects.meetingSuffix();
      });
      const panel = document.createElement('section');
      panel.id = 'meeting-panel-' + tab.key; panel.dataset.pluginTab = tab.key; panel.hidden = true;
      panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', button.id);
      document.querySelector('.meeting-tabs').append(button); element('panel-meeting').append(panel);
    }
    return active;
  }
  function settingsVisible(visible) {
    if (settingsOpen === visible) return;
    settingsOpen = visible;
    if (settingsOpen) renderCatalog();
    else settingsAbort?.abort();
  }
  async function mountSettings(card, pluginId, signal) {
    try {
      const module = await loaders[pluginId]();
      if (!signal.aborted) await module.mountSettings({ element: card, api, signal });
    } catch (error) {
      if (!signal.aborted) {
        const feedback = document.createElement('p');
        feedback.className = 'error';
        feedback.textContent = error.message;
        card.append(feedback);
      }
    }
  }
  function renderCatalog() {
    settingsAbort?.abort();
    settingsAbort = new AbortController();
    const signal = settingsAbort.signal;
    const target = element('plugins-catalog'); target.replaceChildren();
    for (const plugin of catalog) {
      const card = document.createElement('article'); card.className = 'plugin-card';
      card.id = 'plugin-settings-' + plugin.id;
      const title = document.createElement('h3'); title.textContent = plugin.name;
      const description = document.createElement('p'); description.className = 'muted'; description.textContent = plugin.description;
      const status = document.createElement('p'); status.textContent = 'Version ' + plugin.version + ' · ' + (plugin.status === 'active' ? 'Enabled' : plugin.status === 'error' ? 'Error' : 'Disabled');
      const toggle = document.createElement('button'); toggle.type = 'button';
      toggle.className = plugin.enabled ? 'plugin-disable' : 'plugin-enable';
      toggle.textContent = plugin.enabled ? 'Disable' : 'Enable'; toggle.disabled = pending.has(plugin.id);
      toggle.setAttribute('aria-label', toggle.textContent + ' ' + plugin.name);
      toggle.addEventListener('click', async () => {
        if (pending.has(plugin.id)) return;
        pending.add(plugin.id); toggle.disabled = true; element('plugins-feedback').textContent = '';
        try {
          await api('/api/plugins/' + encodeURIComponent(plugin.id) + '/enabled', 'PUT', { enabled: !plugin.enabled });
          pending.delete(plugin.id);
          await refresh();
        } catch (error) {
          element('plugins-feedback').textContent = error.message;
        } finally {
          pending.delete(plugin.id);
          toggle.disabled = false;
        }
      });
      card.append(title, description, status, toggle);
      if (plugin.error) { const error = document.createElement('p'); error.className = 'error'; error.textContent = plugin.error; card.append(error); }
      target.append(card);
      if (settingsOpen && loaders[plugin.id] && plugin.uiContributions.some(c => c.type === 'settings'))
        void mountSettings(card, plugin.id, signal);
    }
    if (!catalog.length) target.textContent = 'No built-in plugins are registered.';
  }
  let refreshNumber = 0;
  async function refresh() {
    const request = ++refreshNumber;
    try {
      const result = await api('/api/plugins', 'GET', undefined, AbortSignal.timeout(10000)); if (request !== refreshNumber) return;
      const next = JSON.stringify(result.plugins);
      catalog = result.plugins;
      if (signature !== next) {
        signature = next;
        renderCatalog(); window.dispatchEvent(new Event('plugins-changed'));
      }
    } catch (error) { element('plugins-feedback').textContent = error.message; }
    finally { if (!ready) { ready = true; window.dispatchEvent(new Event('plugins-changed')); } }
  }
  async function show(meetingId, tab) {
    if (!tab) { unmount(); return; }
    const { key } = tab;
    const identity = meetingId + '/' + key;
    if (mounted === identity) return;
    unmount(); mounted = identity;
    const current = generation, panel = element('meeting-panel-' + key);
    panel.textContent = 'Loading ' + tab.title + '…'; abort = new AbortController(); const signal = abort.signal;
    try {
      const module = await loaders[tab.pluginId]();
      if (current !== generation || signal.aborted) return;
      panel.replaceChildren();
      const release = await module.mount({ element: panel, meetingId, tabId: tab.id, api, signal });
      if (current !== generation || signal.aborted) { release?.(); return; }
      cleanup = release;
    } catch (error) {
      if (current === generation && !signal.aborted) panel.textContent = 'Could not load this plugin. ' + error.message;
    }
  }
  function init() {
    const poll = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', poll);
    setInterval(poll, 5000);
    poll();
  }
  const isActive = id => catalog.some(plugin => plugin.id === id && plugin.status === 'active');
  return { init, refresh, syncTabs, show, unmount, settingsVisible, isActive, isReady: () => ready };
})();
