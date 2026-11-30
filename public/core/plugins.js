/* Only this host is loaded by the base UI. Plugin code is imported on an active tab. */
window.PluginUI = (() => {
  const loaders = { 'transcript-statistics': () => import('/plugins/transcript-statistics.js') };
  let ready = false, catalog = [], signature = '', generation = 0, cleanup = null, abort = null, mounted = '';
  const pending = new Set();
  const element = id => document.getElementById(id);
  const tabs = () => catalog.filter(p => p.status === 'active' && loaders[p.id]).flatMap(p => p.uiContributions
    .filter(c => c.type === 'meeting-tab').map(c => ({ key: 'plugin-' + p.id + '-' + c.id, pluginId: p.id, title: c.title })));
  function unmount() {
    generation++; mounted = ''; abort?.abort(); abort = null;
    try { cleanup?.(); } catch { /* Cleanup failure is local to the contribution. */ }
    cleanup = null;
  }
  function syncTabs() {
    const active = tabs();
    for (const node of document.querySelectorAll('[data-plugin-tab]')) {
      if (!active.some(t => t.key === node.dataset.pluginTab)) node.remove();
    }
    for (const tab of active) {
      if (element('meeting-tab-' + tab.key)) continue;
      const button = document.createElement('button');
      button.id = 'meeting-tab-' + tab.key; button.dataset.pluginTab = tab.key;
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
  }
  function renderCatalog() {
    const target = element('plugins-catalog'); target.replaceChildren();
    for (const plugin of catalog) {
      const card = document.createElement('article'); card.className = 'plugin-card';
      const title = document.createElement('h3'); title.textContent = plugin.name;
      const description = document.createElement('p'); description.className = 'muted'; description.textContent = plugin.description;
      const status = document.createElement('p'); status.textContent = 'Version ' + plugin.version + ' · ' + (plugin.status === 'active' ? 'Enabled' : plugin.status === 'error' ? 'Error' : 'Disabled');
      const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'secondary';
      toggle.textContent = plugin.enabled ? 'Disable' : 'Enable'; toggle.disabled = pending.has(plugin.id);
      toggle.setAttribute('aria-label', toggle.textContent + ' ' + plugin.name);
      toggle.addEventListener('click', async () => {
        if (pending.has(plugin.id)) return;
        pending.add(plugin.id); toggle.disabled = true; element('plugins-feedback').textContent = '';
        try { await api('/api/plugins/' + encodeURIComponent(plugin.id) + '/enabled', 'PUT', { enabled: !plugin.enabled }); await refresh(); }
        catch (error) { element('plugins-feedback').textContent = error.message; }
        finally { pending.delete(plugin.id); renderCatalog(); }
      });
      card.append(title, description, status, toggle);
      if (plugin.error) { const error = document.createElement('p'); error.className = 'error'; error.textContent = plugin.error; card.append(error); }
      target.append(card);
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
        if (mounted && !tabs().some(t => mounted.endsWith('/' + t.key))) unmount();
        syncTabs(); renderCatalog(); window.dispatchEvent(new Event('plugins-changed'));
      }
    } catch (error) { element('plugins-feedback').textContent = error.message; }
    finally { if (!ready) { ready = true; window.dispatchEvent(new Event('plugins-changed')); } }
  }
  async function show(meetingId, key) {
    const tab = tabs().find(t => t.key === key);
    if (!tab) { unmount(); return; }
    const identity = meetingId + '/' + key;
    if (mounted === identity) return;
    unmount(); mounted = identity;
    const current = generation, panel = element('meeting-panel-' + key);
    panel.textContent = 'Loading ' + tab.title + '…'; abort = new AbortController(); const signal = abort.signal;
    try {
      const module = await loaders[tab.pluginId]();
      if (current !== generation || signal.aborted || !tabs().some(t => t.key === key)) return;
      panel.replaceChildren();
      const release = await module.mount({ element: panel, meetingId, api, signal });
      if (current !== generation || signal.aborted) { release?.(); return; }
      cleanup = release;
    } catch (error) {
      if (current === generation && !signal.aborted) panel.textContent = 'Could not load this plugin. ' + error.message;
    }
  }
  async function init() { await refresh(); setInterval(refresh, 5000); }
  return { init, refresh, tabs, show, unmount, isReady: () => ready };
})();
