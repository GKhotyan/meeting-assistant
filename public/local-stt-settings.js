(() => {
  function localServerSettings(id, label, environment, dockerAddress) {
    const el = name => document.getElementById(id + '-' + name);
    const address = el('address');
    const endpoint = '/api/settings/' + id;
    let saved = null;
    let busy = false;

    function controls() {
      const enabled = !!saved && !busy;
      const draft = address.value.trim();
      const loopback = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(draft);
      el('loopback').hidden = !loopback;
      const help = id + '-help';
      address.setAttribute('aria-describedby', loopback ? help + ' ' + id + '-loopback' : help);
      address.disabled = !enabled;
      el('preset').disabled = !enabled;
      el('check').disabled = !enabled || !draft;
      el('save').disabled = !enabled || !draft || (saved.source === 'saved' && draft === saved.address);
      el('reset').hidden = saved?.source !== 'saved';
      el('reset').disabled = !enabled;
    }

    function feedback(message = '', error = false) {
      el('feedback').textContent = message;
      el('feedback').className = error ? 'error' : 'muted';
    }

    async function request(method, body, suffix = '') {
      const response = await fetch(endpoint + suffix, {
        method,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      const value = await response.json();
      if (!response.ok) throw Error(value.error || 'Could not update ' + label + ' settings.');
      return value;
    }

    function showSettings(value) {
      saved = value;
      address.value = value.address ?? '';
      el('status').textContent = {
        saved: 'Using the saved address.',
        environment: 'Using the installation address from ' + environment + '.',
      }[value.source] || 'No server address configured.';
    }

    async function action(kind) {
      if (busy || (kind !== 'load' && !saved)) return;
      if ((kind === 'check' || kind === 'save') && !address.reportValidity()) return;
      const draft = { address: address.value.trim() };
      busy = true;
      controls();
      feedback(kind === 'check' ? 'Checking connection from Meeting Assistant…' : '');
      try {
        if (kind === 'load') showSettings(await request('GET'));
        else if (kind === 'check') feedback((await request('POST', draft, '/check')).message);
        else if (kind === 'save') {
          showSettings(await request('PUT', draft));
          feedback('Address saved.');
        } else {
          showSettings(await request('DELETE', {}));
          feedback('Address reset.');
        }
      } catch (error) {
        if (kind === 'load') el('status').textContent = label + ' settings unavailable.';
        feedback(error.message, true);
      } finally {
        busy = false;
        controls();
      }
    }

    function updateDraft() {
      feedback();
      controls();
    }

    address.addEventListener('input', updateDraft);
    el('preset').addEventListener('click', () => {
      address.value = dockerAddress;
      updateDraft();
      address.focus();
    });
    el('form').addEventListener('submit', event => { event.preventDefault(); void action('save'); });
    el('check').addEventListener('click', () => action('check'));
    el('reset').addEventListener('click', () => action('reset'));
    return () => { if (!saved) void action('load'); };
  }

  const loadWhisper = localServerSettings('whisper', 'Whisper', 'WHISPER_SERVER_URL', 'http://host.docker.internal:18178');
  const loadGigaAM = localServerSettings('gigaam', 'GigaAM-v3', 'GIGAAM_SERVER_URL', 'http://host.docker.internal:9876');
  loadWhisper();

  function loadGigaAMOnSettings() {
    if (/^#settings(?:\/|$)/.test(location.hash)) loadGigaAM();
  }
  window.addEventListener('hashchange', loadGigaAMOnSettings);
  loadGigaAMOnSettings();
})();
