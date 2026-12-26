const transcriptionLanguageNames = new Intl.DisplayNames('en', { type: 'language' });
function transcriptionLanguageName(code) {
  const labels = { auto: 'Auto-detect', multi: 'Multilingual', tl: 'Tagalog', jw: 'Javanese' };
  if (Object.hasOwn(labels, code)) return labels[code];
  try { return transcriptionLanguageNames.of(code) ?? code; }
  catch { return code; }
}
function setTranscriptionLanguages(select, languages, selected) {
  const options = languages.map(code => new Option(transcriptionLanguageName(code), code));
  options.sort((a, b) => a.value === 'auto' ? -1 : b.value === 'auto' ? 1 : a.text.localeCompare(b.text, 'en'));
  select.replaceChildren(...options);
  select.value = selected;
}

/* Dedicated meeting view; hash links keep navigation shareable without a router dependency. */
window.MeetingView = (() => {
  let id = null, generation = 0, session = null;
  let state = null, configured = false, submitting = false, loaded = false, providers = [];
  let selectedProvider, needsProviderChoice;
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
    const afterSummary = tabs.findIndex(tab => tab.key === 'plugin-jira-prepare-updates' || tab.pluginId === 'outgoing-webhooks');
    tabs.splice(afterSummary === -1 ? tabs.length : afterSummary, 0, { key: 'summary' });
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
    Projects.meeting(session);
    setMeetingTime(element('meeting-date'), session.createdAt);
    element('meeting-bot').textContent = session.botName || '';
    const meetingStatus = element('meeting-status');
    meetingStatus.hidden = false;
    meetingStatus.dataset.status = session.status;
    meetingStatus.textContent = labels[session.status] || session.status;
    ScheduleAutomation.renderRun(session.automation);
    const files = session.files.filter(file => file.status === 'ready');
    const audio = element('transcription-file');
    const key = JSON.stringify(files);
    let audioSelectionChanged = false;
    if (key !== fileKey) {
      const previous = audio.value;
      const preferred = fileKey === null ? state?.options?.audioFileId : previous;
      fileKey = key;
      audio.replaceChildren();
      element('meeting-files').replaceChildren();
      for (const file of files) {
        const link = document.createElement('a');
        link.className = 'download'; link.href = fileUrl(id,file.id);
        link.textContent = '↓ ' + file.name + ' · ' + (file.bytes/1024/1024).toFixed(1) + ' MB';
        element('meeting-files').append(link);
        if (file.kind === 'audio') {
          audio.add(new Option(file.name, file.id));
        }
      }
      if ([...audio.options].some(option => option.value === preferred)) audio.value = preferred;
      audioSelectionChanged = audio.value !== previous;
      if (!files.length) element('meeting-files').textContent = 'No finalized files yet. Wait for the recording to finish.';
    }
    const provider = providers.find(item => item.id === selectedProvider);
    configured = !!provider?.configured && !needsProviderChoice;
    const running = submitting || state?.status === 'processing';
    const locked = running || MeetingSummary.isRunning() || !providers.length;
    const hasAudio = audio.options.length > 0;
    const canChooseAudio = audio.options.length > 1;
    const available = !session.recoveryWarning && session.status === 'completed' && hasAudio;
    element('transcription-form').hidden = !hasAudio;
    element('transcription-provider').disabled = !loaded || locked;
    element('transcription-file-field').hidden = !canChooseAudio;
    audio.disabled = !canChooseAudio || !loaded || locked || !available;
    const selectionError = needsProviderChoice ? 'Choose a transcription provider to continue.' : '';
    const providerCopy = transcriptionCopy[provider?.id] || transcriptionCopy.deepgram;
    const target = audioTarget();
    const effective = state?.status === 'processing' ? state.options : target;
    const configuration = element('transcription-configuration');
    configuration.hidden = !effective?.language;
    configuration.textContent = effective?.language ? 'Language: ' + transcriptionLanguageName(effective.language) +
      (provider?.capabilities.includes('diarization') ? ' · Speaker diarization: ' + (effective.diarize ? 'Enabled' : 'Disabled') : '') : '';
    element('transcription-provider-note').textContent = provider ? providerCopy.note + (target ? ' ' + target.endpoint : '') : '';
    element('transcription-submit').disabled = !loaded || locked || !available || !configured || !target?.formVersion;
    element('transcription-submit').textContent = running ? 'Transcribing…' : ['failed','interrupted'].includes(state?.status) ? 'Retry transcription' : state?.transcript ? 'Transcribe again' : 'Get transcription';
    const settings = element('transcription-settings');
    settings.hidden = !loaded || !available || configured || !provider;
    settings.href = '#settings/' + (provider?.id || 'transcription');
    settings.textContent = providerCopy.settingsLabel;
    const status = element('transcription-status');
    const hasError = ['failed','interrupted'].includes(state?.status) || (hasAudio && (catalogError || selectionError));
    status.className = hasError ? 'error' : 'muted';
    if (!loaded) status.textContent = 'Loading transcription…';
    else if (state?.status === 'processing') status.textContent = 'Transcribing audio…';
    else if (!hasAudio) status.textContent = ['No finalized audio file is available for transcription.', state?.error].filter(Boolean).join(' ');
    else if (session.status !== 'completed') status.textContent = state?.error || 'Transcription requires a completed recording with a finalized audio file.';
    else status.textContent = catalogError || (!providers.length ? 'Loading providers…' :
      state?.error || selectionError || state?.summaryUnavailable || (available && !configured ? providerCopy.missing :
        available && !target ? 'The selected audio file is unavailable for transcription.' :
          state?.transcript ? 'Transcript ready.' : 'No transcription yet.'));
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
        const providerId = transcript.provider || 'deepgram';
        const language = transcriptionLanguageName(transcript.language) +
          (transcript.detectedLanguage ? ' (detected: ' + transcriptionLanguageName(transcript.detectedLanguage) + ')' : '');
        meta.textContent = [providerId, transcript.audioFile, 'Language: ' + language,
          providerId === 'deepgram' && 'Speaker diarization: ' + (transcript.diarize ? 'Enabled' : 'Disabled'),
          transcript.model, new Date(transcript.createdAt).toLocaleString('en-US')].filter(Boolean).join(' · ');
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
    if (audioSelectionChanged || !available || !element('meeting-audio').getAttribute('src')) player(audio.value);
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
        element('transcription-feedback').textContent = 'The audio or transcription settings changed. Review them and choose a provider again.';
      }
      if (first) {
        selectedProvider = state.options?.provider ?? 'deepgram';
      }
      element('meeting-error').textContent = meeting.error || (!meeting.readOnly && meeting.recoveryWarning) || '';
      render();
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
    back.hidden = false;
    element('workspace-eyebrow').hidden = true;
    element('page-description').hidden = true;
    element('meeting-header-info').hidden = false;
    back.href = match[3] ? '#' + match[3] : '#';
    element('meeting-back-label').textContent = match[3] ? 'Back to project' : 'Back to meetings';
    const changed = id !== match[1];
    if (changed) {
      close(); providers = []; catalogError = ''; id = match[1]; MeetingSummary.open(id, render); session = null; state = null; loaded = false; configured = false; submitting = false; resultKey = null; fileKey = null;
      element('page-title').textContent = 'Loading meeting…';
      Projects.resetMeeting();
      setMeetingTime(element('meeting-date'));
      element('meeting-bot').textContent = '';
      element('meeting-status').hidden = true;
      element('meeting-error').textContent = '';
      element('meeting-files').replaceChildren(); element('transcript-result').replaceChildren();
      element('transcription-file').replaceChildren();
      element('transcription-form').hidden = true;
      element('transcription-file-field').hidden = true;
      element('transcription-settings').hidden = true;
      selectedProvider = 'deepgram'; needsProviderChoice = false;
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
      render();
    });
    element('transcription-form').addEventListener('submit',async event=>{
      event.preventDefault();
      const target = audioTarget();
      if (!id || submitting || element('transcription-submit').disabled || !target?.formVersion) return;
      const { formVersion, provider, audioFileId } = target;
      const current = generation, meetingId = id;
      requestNumber++; submitting = true; element('transcription-feedback').textContent = ''; render();
      try {
        const result = await api(endpoint() + '/transcription','POST',{formVersion, provider, audioFileId});
        if (current !== generation || meetingId !== id) return;
        requestNumber++; state = { ...result, destinations: state.destinations };
      } catch(error) {
        if (current !== generation || meetingId !== id) return;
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
