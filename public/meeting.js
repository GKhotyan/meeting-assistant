/* Dedicated meeting view; hash links keep navigation shareable without a router dependency. */
window.MeetingView = (() => {
  let id = null, generation = 0, session = null;
  let state = null, configured = false, submitting = false, loaded = false, providers = [];
  let selectedProvider, selectedLanguage, selectedDiarize, needsProviderChoice;
  let storageRequest;
  let catalogError = '';
  let resultKey = null, fileKey = null, requestNumber = 0, pendingRefresh = null, pendingSeek = null;
  const element = id => document.getElementById(id);
  const endpoint = () => '/api/sessions/' + encodeURIComponent(id);
  const fileUrl = (sessionId, fileId) => '/api/sessions/' + encodeURIComponent(sessionId) + '/files/' + encodeURIComponent(fileId);
  const coreAutomationTabs = { 'core:deepgram': 'transcription', 'core:summary': 'summary' };
  const transcriptionCopy = {
    deepgram: {
      note: 'The selected audio is sent to Deepgram using your saved key. Provider charges may apply.',
      missing: 'Save a Deepgram API key in Settings to transcribe this meeting.',
      settingsLabel: 'Configure Deepgram in Settings',
    },
    whisper: {
      note: 'Audio is sent to the configured Whisper server. No Deepgram key is required.',
      missing: 'Set the Whisper server URL in Settings to transcribe this meeting.',
      settingsLabel: 'Configure Whisper in Settings',
    },
    gigaam: {
      note: 'GigaAM-v3 processes Russian audio on your configured server and returns timestamped segments.',
      missing: 'Set the GigaAM-v3 server URL in Settings to transcribe this meeting.',
      settingsLabel: 'Configure GigaAM-v3 in Settings',
    },
  };
  const time = seconds => {
    const whole = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(whole / 3600);
    return (hours ? hours + ':' : '') + String(Math.floor(whole / 60) % 60).padStart(2,'0') + ':' + String(whole % 60).padStart(2,'0');
  };
  function cancelSeek() {
    if (pendingSeek) element('meeting-audio').removeEventListener('loadedmetadata', pendingSeek);
    pendingSeek = null;
  }
  function player(fileId) {
    const audio = element('meeting-audio');
    const file = session?.files.find(file => file.id === fileId && file.kind === 'audio' && file.status === 'ready');
    element('meeting-player').hidden = !file;
    const source = file ? fileUrl(id, file.id) + '?play=1' : '';
    if ((audio.getAttribute('src') || '') !== source) {
      cancelSeek();
      audio.pause();
      if (source) audio.src = source;
      else audio.removeAttribute('src');
      audio.load();
    }
  }
  function close() {
    storageRequest?.abort();
    element('meeting-storage-usage').textContent = '';
    element('meeting-storage-check').disabled = false;
    cancelSeek();
    window.PluginUI?.unmount();
    if (id) { element('meeting-audio').pause(); element('meeting-audio').removeAttribute('src'); element('meeting-audio').load(); }
    MeetingSummary.close();
    ScheduleAutomation.renderRun(null);
    id = null; generation++; requestNumber++; pendingRefresh = null;
  }
  function selectTab(next) {
    const pluginTabs = PluginUI.syncTabs(session);
    const pluginTab = pluginTabs.find(tab => tab.key === next && !tab.disabled);
    const tabs = [{ key: 'recording' }, { key: 'transcription' }, ...pluginTabs];
    const webhook = tabs.findIndex(tab => tab.pluginId === 'outgoing-webhooks');
    tabs.splice(webhook === -1 ? tabs.length : webhook, 0, { key: 'summary' });
    const stepIds = session?.automationStepIds ?? [];
    const automated = new Set(stepIds.map(step => coreAutomationTabs[step] ?? step.split(':')[0]));
    const available = tabs.some(tab => tab.key === next && !tab.disabled);
    const tabList = document.querySelector('.meeting-tabs');
    void PluginUI.show(id, pluginTab);
    for (const [index, tab] of tabs.entries()) {
      const { key } = tab;
      const button = element('meeting-tab-' + key);
      if (tabList.children[index] !== button) tabList.insertBefore(button, tabList.children[index] ?? null);
      const inAutomation = tab.automationStep
        ? stepIds.includes(tab.pluginId + ':' + tab.automationStep)
        : automated.has(tab.pluginId ?? key);
      button.classList.toggle('automation-tab', inAutomation);
      if (inAutomation) button.setAttribute('aria-description', 'Included in automation');
      else button.removeAttribute('aria-description');
      const selected = key === (available ? next : 'recording');
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
      element('meeting-panel-' + key).hidden = !selected;
    }
    const waiting = next.startsWith('plugin-') && (!PluginUI.isReady() || !session);
    if (!available && !waiting) location.replace('#meeting/' + id + '/recording' + Projects.meetingSuffix());
  }
  function audioTarget() {
    return state?.destinations?.find(item => item.provider === selectedProvider &&
      item.audioFileId === element('transcription-file').value);
  }
  function render() {
    if (!id || !session) return;
    element('page-title').textContent = session.meetingName || 'Meeting';
    element('page-description').textContent = 'Recording, transcript and summary, together.';
    Projects.meeting(session);
    element('meeting-meta').textContent = new Date(session.createdAt).toLocaleString('en-US') + ' · ' + session.botName + ' · ' + (labels[session.status] || session.status);
    ScheduleAutomation.renderRun(session.automation);
    const files = session.files.filter(file => file.status === 'ready');
    const key = JSON.stringify(files);
    if (key !== fileKey) {
      fileKey = key;
      const selected = element('transcription-file').value;
      element('transcription-file').replaceChildren();
      element('meeting-files').replaceChildren();
      for (const file of files) {
        const link = document.createElement('a');
        link.className = 'download'; link.href = fileUrl(id,file.id);
        link.textContent = '↓ ' + file.name + ' · ' + (file.bytes/1024/1024).toFixed(1) + ' MB';
        element('meeting-files').append(link);
        if (file.kind === 'audio') {
          const option = document.createElement('option'); option.value = file.id; option.textContent = file.name;
          element('transcription-file').append(option);
        }
      }
      if ([...element('transcription-file').options].some(option => option.value === selected)) element('transcription-file').value = selected;
      if (!files.length) element('meeting-files').textContent = 'No finalized files yet. Wait for the recording to finish.';
    }
    const provider = providers.find(item => item.id === selectedProvider);
    configured = !!provider?.configured && !needsProviderChoice;
    const running = submitting || state?.status === 'processing';
    const locked = running || MeetingSummary.isRunning() || !providers.length;
    const available = !session.recoveryWarning && session.status === 'completed' && !!element('transcription-file').value;
    element('transcription-provider').disabled = !loaded || locked;
    for (const name of ['file','language']) element('transcription-' + name).disabled = !loaded || locked || !available;
    const diarize = element('transcription-diarize');
    diarize.disabled = !loaded || locked || !available || (!selectedDiarize && !provider?.capabilities.includes('diarization'));
    diarize.checked = selectedDiarize;
    const language = element('transcription-language');
    const languages = provider?.languages ?? [];
    selectedLanguage ??= languages.includes('ru') ? 'ru' : languages[0];
    language.replaceChildren();
    for (const code of new Set([...languages, ...(selectedLanguage ? [selectedLanguage] : [])])) {
      const option = document.createElement('option'); option.value = code;
      option.textContent = ({ru:'Russian',en:'English',de:'German',fr:'French',es:'Spanish',it:'Italian',pt:'Portuguese',uk:'Ukrainian',multi:'Multilingual'})[code] || code;
      option.disabled = !languages.includes(code);
      language.append(option);
    }
    language.value = selectedLanguage ?? '';
    const validOptions = languages.includes(selectedLanguage) && (!selectedDiarize || provider?.capabilities.includes('diarization'));
    const selectionError = needsProviderChoice ? 'Selected provider is unavailable. Choose a provider to continue.' :
      configured && !validOptions ? 'Choose a supported audio language and speaker identification setting.' : '';
    const providerCopy = transcriptionCopy[provider?.id] || transcriptionCopy.deepgram;
    const target = audioTarget();
    element('transcription-provider-note').textContent = provider ? providerCopy.note + (target ? ' ' + target.endpoint : '') : '';
    element('transcription-submit').disabled = !loaded || locked || !available || !configured || !validOptions ||
      (providerCopy !== transcriptionCopy.deepgram && !target?.formVersion);
    element('transcription-submit').textContent = running ? 'Transcribing…' : ['failed','interrupted'].includes(state?.status) ? 'Retry transcription' : state?.transcript ? 'Transcribe again' : 'Get transcription';
    const settings = element('transcription-settings');
    settings.hidden = !loaded || configured || !provider;
    settings.href = '#settings/' + (provider?.id || 'transcription');
    settings.textContent = providerCopy.settingsLabel;
    const status = element('transcription-status');
    status.className = catalogError || selectionError || ['failed','interrupted'].includes(state?.status) ? 'error' : 'muted';
    status.textContent = !loaded ? 'Loading transcription…' : catalogError || selectionError || (!providers.length ? 'Loading providers…' : state?.status === 'processing' ? 'Transcribing audio…' :
      state?.error || state?.summaryUnavailable || (available && !configured ? providerCopy.missing :
        state?.transcript ? 'Transcript ready.' : !available ? 'Transcription requires a completed recording with a finalized audio file.' : 'No transcription yet.'));
    if (session.readOnly) {
      status.className = 'muted';
      status.textContent = state?.error || (state?.transcript ? 'Saved transcript' : 'No saved transcript.');
    }
    const transcript = state?.transcript;
    const sourceFile = transcript && files.find(file => file.kind === 'audio' &&
      (transcript.audioFileId ? file.id === transcript.audioFileId : file.name === transcript.audioFile));
    const nextKey = JSON.stringify([state?.status, transcript, sourceFile?.id]);
    if (nextKey !== resultKey) {
      resultKey = nextKey;
      const result = element('transcript-result'); result.replaceChildren();
      if (transcript) {
        const meta = document.createElement('p'); meta.className = 'muted';
        meta.textContent = (transcript.provider || 'deepgram') + ' · ' + transcript.audioFile + ' · ' + transcript.language + ' · ' + transcript.model + ' · ' + new Date(transcript.createdAt).toLocaleString('en-US');
        result.append(meta);
        if (state.status !== 'completed') {
          const prior = document.createElement('p'); prior.className = 'muted'; prior.textContent = 'Previous successful transcript'; result.append(prior);
        }
        if (transcript.segments?.length) {
          for (const segment of transcript.segments) {
            const row = document.createElement('div'); row.className = 'transcript-segment';
            const timestamp = document.createElement('button'); timestamp.type = 'button'; timestamp.className = 'timestamp'; timestamp.textContent = time(segment.start);
            timestamp.disabled = !sourceFile;
            timestamp.setAttribute('aria-label','Play from ' + time(segment.start));
            timestamp.addEventListener('click', () => {
              player(sourceFile.id);
              const audio = element('meeting-audio');
              const current = generation, meetingId = id, source = audio.getAttribute('src');
              const seek = () => {
                cancelSeek();
                if (current !== generation || meetingId !== id || audio.getAttribute('src') !== source) return;
                audio.currentTime = segment.start; audio.play().catch(() => {});
              };
              cancelSeek();
              if (audio.readyState >= 1) seek();
              else { pendingSeek = seek; audio.addEventListener('loadedmetadata', seek, { once:true }); }
            });
            const copy = document.createElement('div');
            if (Number.isInteger(segment.speaker)) {
              const speaker = document.createElement('strong'); speaker.className = 'speaker'; speaker.textContent = 'Speaker ' + (segment.speaker + 1); copy.append(speaker);
            }
            const text = document.createElement('p'); text.textContent = segment.text; copy.append(text); row.append(timestamp,copy);result.append(row);
          }
          const full = document.createElement('details');
          full.className = 'full-transcript';
          const summary = document.createElement('summary');
          summary.textContent = 'Full transcript';
          const text = document.createElement('p');
          text.className = 'transcript-text';
          text.textContent = transcript.text;
          full.append(summary, text);
          result.append(full);
        } else {
          const text = document.createElement('p'); text.className = 'transcript-text'; text.textContent = transcript.text || 'No speech was detected in this audio.'; result.append(text);
        }
      }
    }
    MeetingSummary.update(session, submitting ? { status:'processing' } : state);
    if (!available || !element('meeting-audio').getAttribute('src')) player(element('transcription-file').value);
  }
  function refresh() {
    if (!id) return Promise.resolve();
    if (pendingRefresh) return pendingRefresh;
    const pending = Promise.all([load(), MeetingSummary.refresh()]);
    pendingRefresh = pending;
    pending.finally(() => { if (pendingRefresh === pending) pendingRefresh = null; });
    return pending;
  }
  async function load() {
    const current = generation, meetingId = id, request = ++requestNumber;
    try {
      const catalogRequest = api('/api/providers').catch(error => ({error:error.message}));
      const [meeting, transcription] = await Promise.all([api(endpoint()),api(endpoint() + '/transcription')]);
      if (current !== generation || meetingId !== id || request !== requestNumber) return;
      const first = !loaded;
      const previousTarget = audioTarget();
      session = meeting; state = transcription; loaded = true;
      if (previousTarget && previousTarget.formVersion !== audioTarget()?.formVersion) {
        needsProviderChoice = true;
        element('transcription-feedback').textContent = 'The audio or destination changed. Review the address and choose a provider again.';
      }
      if (first) {
        selectedProvider = state.options?.provider ?? 'deepgram';
        selectedLanguage = state.options?.language;
        selectedDiarize = !!state.options?.diarize;
      }
      element('meeting-error').textContent = meeting.error || (!meeting.readOnly && meeting.recoveryWarning) || '';
      render();
      if (first && state.options?.audioFileId && [...element('transcription-file').options].some(option => option.value === state.options.audioFileId)) {
        element('transcription-file').value = state.options.audioFileId; player(state.options.audioFileId);
      }
      route();
      const catalog = await catalogRequest;
      if (current !== generation || meetingId !== id || request !== requestNumber) return;
      providers = catalog.stt || [];
      catalogError = providers.length ? '' : 'Transcription unavailable. ' + (catalog.error || 'Check provider settings.');
      if (Array.isArray(catalog.stt) && !providers.some(item => item.id === selectedProvider)) needsProviderChoice = true;
      const providerSelect = element('transcription-provider');
      providerSelect.replaceChildren();
      if (needsProviderChoice || !providers.some(item => item.id === selectedProvider)) {
        const option = document.createElement('option');
        option.value = '';
        option.disabled = true;
        option.textContent = 'Unavailable (' + selectedProvider + ')';
        providerSelect.append(option);
      }
      providers.forEach(item => { const option=document.createElement('option'); option.value=item.id; option.textContent=item.name; providerSelect.append(option); });
      providerSelect.value = needsProviderChoice ? '' : selectedProvider;
      if (providerSelect.selectedIndex === -1) providerSelect.value = '';
      render();
    } catch (error) {
      if (current !== generation || request !== requestNumber) return;
      element('meeting-error').textContent = error.message;
      if (!loaded) element('transcription-status').textContent = 'Could not load transcription. Reopen this meeting to try again.';
    }
  }
  function route() {
    const match = /^#meeting\/([a-zA-Z0-9-]+)\/([a-z][a-z0-9-]*)(?:\?from=(project\/[a-zA-Z0-9-]+(?:\/page\/[1-9][0-9]*|\/overview)?))?$/.exec(location.hash);
    if (!match) {
      void Projects.routeWorkspace();
      return;
    }
    setSettingsExpanded(false);
    PluginUI.settingsVisible(false);
    const back = element('meeting-back');
    back.href = match[3] ? '#' + match[3] : '#';
    element('meeting-back-label').textContent = match[3] ? 'Back to project' : 'Back to meetings';
    const changed = id !== match[1];
    if (changed) {
      close(); providers = []; catalogError = ''; id = match[1]; MeetingSummary.open(id, render); session = null; state = null; loaded = false; configured = false; submitting = false; resultKey = null; fileKey = null;
      element('page-title').textContent = 'Loading meeting…'; element('page-description').textContent = '';
      Projects.resetMeeting();
      element('meeting-meta').textContent = ''; element('meeting-error').textContent = '';
      element('meeting-files').replaceChildren(); element('transcript-result').replaceChildren();
      element('transcription-file').replaceChildren(); selectedProvider = 'deepgram'; selectedLanguage = undefined; selectedDiarize = false; needsProviderChoice = false;
      element('transcription-provider').replaceChildren(); element('transcription-provider').disabled = true;
      element('transcription-feedback').textContent = ''; element('transcription-status').textContent = 'Loading transcription…';
      element('transcription-submit').disabled = true; element('meeting-player').hidden = true;
    }
    for (const name of workspaceTabs) element('panel-' + name).hidden = true;
    element('tab-now').setAttribute('aria-selected','true');
    element('tab-now').tabIndex = 0;
    for (const name of ['projects','schedule','settings']) { element('tab-' + name).setAttribute('aria-selected','false'); element('tab-' + name).tabIndex = -1; }
    element('panel-meeting').hidden = false;
    selectTab(match[2]);
    if (changed) { element('page-title').focus(); void refresh(); }
  }
  function init() {
    MeetingSummary.init();
    for (const name of ['recording','transcription','summary']) {
      element('meeting-tab-' + name).addEventListener('click', () => { if (id) location.hash = 'meeting/' + id + '/' + name + Projects.meetingSuffix(); });

    }
    document.querySelector('.meeting-tabs').addEventListener('keydown', event => {
      if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
      const buttons = [...document.querySelectorAll('.meeting-tabs [role=tab]:not(:disabled)')];
      const index = buttons.indexOf(event.target); if (index < 0) return;
      event.preventDefault();
      const target = event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1) : buttons[(index + (event.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length];
      target.click(); target.focus();
    });
    element('meeting-storage-check').addEventListener('click', async event => {
      if (!id) return;
      const button = event.currentTarget;
      const result = element('meeting-storage-usage');
      storageRequest = new AbortController();
      const { signal } = storageRequest;
      button.disabled = true;
      result.textContent = 'Checking recording storage…';
      try {
        const usage = await api(endpoint() + '/storage', 'GET', undefined, signal);
        if (signal.aborted) return;
        result.textContent = [
          'Final audio ' + formatRecordingBytes(usage.finalAudioBytes),
          'Recovery chunks ' + formatRecordingBytes(usage.recoveryChunkBytes),
          'Other temporary data ' + formatRecordingBytes(usage.temporaryBytes),
          Number.isFinite(usage.availableBytes) ? 'Free on volume ' + formatRecordingBytes(usage.availableBytes) : undefined,
        ].filter(Boolean).join(' · ');
      } catch (error) {
        if (!signal.aborted) result.textContent = error.message;
      } finally {
        if (!signal.aborted) button.disabled = false;
      }
    });
    element('transcription-file').addEventListener('change',()=>{ player(element('transcription-file').value); render(); });
    element('transcription-provider').addEventListener('change', event => {
      const provider = providers.find(item => item.id === event.target.value);
      if (!provider) return;
      selectedProvider = provider.id;
      element('transcription-feedback').textContent = '';
      needsProviderChoice = false;
      if (!provider.languages.includes(selectedLanguage)) selectedLanguage = undefined;
      if (!provider.capabilities.includes('diarization')) selectedDiarize = false;
      render();
    });
    element('transcription-language').addEventListener('change', event => { selectedLanguage = event.target.value; render(); });
    element('transcription-diarize').addEventListener('change', event => { selectedDiarize = event.target.checked; render(); });
    element('transcription-form').addEventListener('submit',async event=>{
      event.preventDefault(); if (!id || submitting || element('transcription-submit').disabled) return;
      const current = generation, meetingId = id;
      requestNumber++; submitting = true; element('transcription-feedback').textContent = ''; render();
      try {
        const result = await api(endpoint() + '/transcription','POST',{formVersion:audioTarget()?.formVersion,provider:selectedProvider,audioFileId:element('transcription-file').value,language:selectedLanguage,diarize:selectedDiarize});
        if (current !== generation || meetingId !== id) return;
        requestNumber++; state = result;
      } catch(error) {
        if (current !== generation || meetingId !== id) return;
        if (error.status === 409 && audioTarget()) needsProviderChoice = true;
        element('transcription-feedback').className = 'error'; element('transcription-feedback').textContent = error.message;
      } finally {
        if (current === generation && meetingId === id) { submitting = false; render(); }
      }
    });
    window.addEventListener('plugins-changed', () => {
      if (!location.hash.startsWith('#meeting/')) return;
      route();
      void refresh();
    });
    window.addEventListener('hashchange',route); route();
    const poll = () => { if (!document.hidden) void refresh(); };
    setInterval(poll, 2000);
    document.addEventListener('visibilitychange', poll);
  }
  return {init,route,refresh,close};
})();
