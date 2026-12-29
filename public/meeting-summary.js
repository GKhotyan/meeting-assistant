/* Summary lifecycle is independent of transcription loading and navigation. */
window.MeetingSummary = (() => {
  const el = name => document.getElementById('summary-' + name);
  let id = null, generation = 0, requestNumber = 0, pending = null, busy = false, loaded = false;
  let state = null, meeting = null, transcription = null, resultKey = null, onChange = () => {};
  let override, selectionTimer, pickerVersion = 0;
  function resetPicker() {
    clearTimeout(selectionTimer);
    pickerVersion++;
    override = undefined;
    el('options').hidden = true;
    el('choose').setAttribute('aria-expanded', 'false');
    el('run-picker').replaceChildren();
  }
  function choose(selection) {
    requestNumber++;
    pending = null;
    override = selection || undefined;
    state = { ...state, destination: undefined, formVersion: undefined };
    render();
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(refresh, 200);
  }
  let editor = null, editorVersion = 0, editorSaving = false;
  const endpoint = () => '/api/sessions/' + encodeURIComponent(id) + '/summary';
  const providerName = provider => (provider === 'openai' ? 'OpenAI' : provider === 'zai' ? 'z.ai' : 'OpenAI-compatible model');
  function close() {
    resetPicker();
    editorVersion++; editor = null; editorSaving = false;
    if (el('prompt-editor').open) el('prompt-editor').close();
    id = null; generation++; requestNumber++; pending = null; busy = false; loaded = false;
    state = null; meeting = null; transcription = null; resultKey = null; onChange = () => {};
  }
  function open(next, callback) {
    close(); id = next; onChange = callback;
    el('feedback').textContent = ''; el('result').replaceChildren(); el('instructions-text').textContent = '';
    render();
  }
  function isRunning() { return busy || state?.status === 'processing'; }
  function update(session, transcript) { meeting = session; transcription = transcript; render(); }
  function inline(parent, text) {
    // Small Markdown subset; never interpret HTML, links or model-generated URLs.
    for (const part of text.split(/(\*\*[^*\n]+\*\*)/g)) {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        const strong = document.createElement('strong'); strong.textContent = part.slice(2,-2); parent.append(strong);
      } else parent.append(document.createTextNode(part));
    }
  }
  function showText(text) {
    const container = el('result'); container.replaceChildren();
    let list = null;
    for (const line of text.split('\n')) {
      const heading = /^(#{1,6})\s+(.+)$/.exec(line), bullet = /^\s*[-*]\s+(.+)$/.exec(line);
      if (bullet) {
        if (!list) { list = document.createElement('ul'); container.append(list); }
        const item = document.createElement('li'); inline(item,bullet[1]); list.append(item);
      } else {
        list = null;
        if (!line.trim()) continue;
        const block = document.createElement(heading ? 'h' + Math.min(4, heading[1].length + 1) : 'p');
        inline(block,heading ? heading[2] : line); container.append(block);
      }
    }
  }
  function render() {
    if (!id) return;
    const running = isRunning(), result = state?.result;
    const selection = state?.instructions?.summaryModel;
    const selected = state?.destination;
    const blocker = state?.blockedBy;
    const matches = state?.sourceHash && state.sourceHash === (transcription?.previousTranscriptHash ?? transcription?.sourceHash);
    const previous = ['failed','interrupted'].includes(transcription?.status) && !!transcription.previousTranscriptHash;
    const ready = !meeting?.recoveryWarning && meeting?.status === 'completed' && !transcription?.summaryUnavailable &&
      (transcription?.status === 'completed' || previous) && !!transcription.transcript?.text?.trim();
    el('submit').disabled = !loaded || running || !!blocker || !selected || !state.formVersion || !matches || !ready;
    el('submit').textContent = running ? 'Generating…' : previous ? 'Generate from previous transcript' :
      result ? 'Generate again' : ['failed','interrupted'].includes(state?.status) ? 'Retry summary' : 'Generate summary';
    el('choose').disabled = running;
    el('choose').hidden = !loaded || !!meeting?.readOnly || !!blocker;
    el('settings').hidden = !loaded || !!selected || !!blocker;
    el('prerequisite').hidden = !blocker || !!meeting?.readOnly;
    if (blocker) el('prerequisite').href = '#meeting/' + encodeURIComponent(id) + '/' +
      encodeURIComponent(blocker.meetingTab) + Projects.meetingSuffix();
    el('provider').textContent = selected ? 'Next summary · ' + (override ? 'This run: ' : selection ? 'Schedule: ' : 'AI settings default: ') + selected.name + ' · ' + selected.model +
      ' · Reasoning: ' + (selected.effort === 'default' ? 'model default' : selected.effort) + ' · ' + selected.endpoint : '';
    el('sources').hidden = !selected;
    el('sources').textContent = 'Additional sources for next summary: ' + (state?.contextSources?.join(', ') || 'None');
    const progress = state?.progress;
    el('status').className = state?.formError || ['failed','interrupted'].includes(state?.status) ? 'error' : 'muted';
    el('status').textContent = !loaded ? 'Loading summary…' : state?.formError ? state.formError :
      state?.status === 'processing' ?
      (progress ? { summarizing:'Summarizing transcript', extracting:'Extracting notes from ' + progress.parts + ' transcript parts', merging:'Merging ordered notes' }[progress.stage] + '… ' + progress.completedRequests + ' requests completed.' : 'Preparing summary…') :
      blocker?.message || state?.error || transcription?.summaryUnavailable ||
      (transcription?.status === 'processing' ? 'Wait for transcription to finish before generating a summary.' :
        !ready ? 'Complete a nonempty transcription before generating a summary.' :
        !matches ? 'Refresh the meeting to review the current transcript.' :
        previous ? 'The latest transcription ' + (transcription.status === 'failed' ? 'failed' : 'was interrupted') +
          '. You can use the previous transcript from ' + new Date(transcription.transcript.createdAt).toLocaleString('en-US') + '.' :
        result ? 'Summary ready.' : 'No summary yet.');
    if (meeting?.readOnly && loaded)
      el('status').textContent = state?.error || (result ? 'Saved summary' : 'No saved summary.');
    el('previous').hidden = !result || state.status === 'completed';
    el('stale').hidden = !!meeting?.readOnly || !result || !state.stale;
    el('stale').textContent = state?.instructionsChanged
      ? 'Summary instructions have changed. Generate again to use the current instructions. The saved summary still shows its original instructions below.'
      : 'The transcript has changed or is unavailable. Review the saved transcript before generating again.';
    const instructions = state?.instructions;
    el('instructions-origin').textContent = instructions ? 'Current instructions (prompt): ' + (instructions.promptOrigin === 'schedule' ? 'Schedule · ' + instructions.scheduleName : instructions.promptOrigin === 'recording' ? 'Recording snapshot' : 'Default instructions') : '';
    el('edit-prompt').hidden = !loaded || instructions?.promptOrigin !== 'schedule' || !instructions?.scheduleId;
    el('next-instructions').hidden = !instructions;
    if (instructions && el('next-prompt').textContent !== instructions.prompt) el('next-prompt').textContent = instructions.prompt;
    el('actions').hidden = !result;
    el('meta').hidden = !result;
    el('instructions').hidden = !result;
    el('context-notice').hidden = !result?.contextWarnings?.length && !result?.additionalContext?.length;
    el('context-notice').textContent = [...(result?.contextWarnings || []), ...(result?.additionalContext?.length ? ['Additional sources: ' + result.additionalContext.map(source => source.pluginId + ' · ' + source.source).join('; ')] : [])].join(' ');
    if (result) {
      el('meta').textContent = 'Saved result · ' + (result.providerName || providerName(result.provider)) + ' · ' + result.model + ' · ' + new Date(result.createdAt).toLocaleString('en-US') + ' · ' + result.requests + (result.requests === 1 ? ' request' : ' requests') + (result.contextFallback ? ' · Conservative context limit for an unlisted model' : '');
      el('download').href = endpoint() + '/download';
      el('instructions-text').textContent = result.prompt;
    }
    const nextKey = result?.text || '';
    if (nextKey !== resultKey) { resultKey = nextKey; showText(nextKey); }
  }
  async function load() {
    const current = generation, meetingId = id, request = ++requestNumber, path = endpoint();
    try {
      const summary = override ? await api(path + '/preview', 'POST', override) : await api(path);
      if (current !== generation || meetingId !== id || request !== requestNumber) return;
      if (state && (state.status !== summary.status || state.result?.createdAt !== summary.result?.createdAt)) el('feedback').textContent = '';
      state = summary; loaded = true; render(); onChange();
    } catch(error) {
      if (current !== generation || meetingId !== id || request !== requestNumber) return;
      el('feedback').className = 'error'; el('feedback').textContent = error.message;
      if (!loaded) el('status').textContent = 'Could not load summary. Retrying automatically…';
    }
  }
  function refresh() {
    if (!id || busy) return Promise.resolve();
    if (pending) return pending;
    const promise = load(); pending = promise;
    promise.finally(() => { if (pending === promise) pending = null; });
    return promise;
  }
  function init() {
    el('choose').onclick = async () => {
      const options = el('options');
      options.hidden = !options.hidden;
      el('choose').setAttribute('aria-expanded', String(!options.hidden));
      const version = ++pickerVersion;
      if (options.hidden) return;
      const root = el('run-picker');
      root.textContent = 'Loading providers…';
      try {
        const catalog = await api('/api/schedules/ai-options');
        if (version !== pickerVersion) return;
        const initial = override || state.instructions?.summaryModel || state.destination;
        modelPicker(root, 'For this summary only', catalog, initial, choose);
      } catch {
        if (version === pickerVersion) root.textContent = 'Could not load AI settings.';
      }
    };
    el('reset').onclick = () => { resetPicker(); choose(); };

    el('edit-prompt').addEventListener('click', async () => {
      const instructions = state?.instructions;
      if (!id || !instructions?.scheduleId || instructions.promptOrigin !== 'schedule') return;
      const version = ++editorVersion, meetingId = id;
      editor = null; editorSaving = false;
      el('prompt-draft').value = ''; el('prompt-draft').disabled = true;
      el('prompt-save').disabled = true; el('prompt-save').textContent = 'Save shared prompt'; el('prompt-cancel').disabled = false;
      el('prompt-error').textContent = ''; el('prompt-count').textContent = 'Loading saved prompt…';
      el('prompt-warning').textContent = 'These instructions (prompt) are shared by all recordings linked to “' + instructions.scheduleName + '”. Saving changes the instructions for future summary generations for all meetings of this type, including existing recordings.';
      el('prompt-editor').showModal();
      try {
        const value = await api('/api/schedules');
        if (version !== editorVersion || id !== meetingId || !el('prompt-editor').open) return;
        const rule = value.schedules.find(rule => rule.id === instructions.scheduleId);
        if (!rule) throw new Error('This recurring meeting was removed. Close the editor and reload the summary.');
        editor = { scheduleId: rule.id, expectedSummaryPrompt: rule.summaryPrompt || '' };
        el('prompt-draft').value = editor.expectedSummaryPrompt; el('prompt-draft').disabled = false; el('prompt-save').disabled = false;
        el('prompt-count').textContent = el('prompt-draft').value.length.toLocaleString('en-US') + ' / 8,000 characters';
        el('prompt-draft').focus();
      } catch (error) { if (version === editorVersion && id === meetingId) el('prompt-error').textContent = error.message; }
    });
    el('prompt-draft').addEventListener('input', () => {
      el('prompt-count').textContent = el('prompt-draft').value.length.toLocaleString('en-US') + ' / 8,000 characters';
    });
    el('prompt-editor').addEventListener('cancel', event => { if (editorSaving) event.preventDefault(); });
    el('prompt-editor').addEventListener('close', () => { editorVersion++; editor = null; });
    el('prompt-cancel').addEventListener('click', () => { if (!editorSaving) el('prompt-editor').close(); });
    el('prompt-editor-form').addEventListener('submit', async event => {
      event.preventDefault(); if (!editor || editorSaving) return;
      const version = editorVersion, meetingId = id, target = { ...editor };
      editorSaving = true; el('prompt-save').disabled = true; el('prompt-cancel').disabled = true; el('prompt-draft').disabled = true;
      el('prompt-save').textContent = 'Saving…'; el('prompt-error').textContent = '';
      try {
        await api('/api/schedules/' + encodeURIComponent(target.scheduleId), 'PUT', { summaryPrompt: el('prompt-draft').value, expectedSummaryPrompt: target.expectedSummaryPrompt });
        if (version !== editorVersion || id !== meetingId) return;
        editorSaving = false; el('prompt-editor').close();
        el('feedback').className = 'muted'; el('feedback').textContent = 'Shared instructions (prompt) saved for this meeting type. Generate again to update an existing summary.';
        await refresh();
      } catch (error) { if (version === editorVersion && id === meetingId) el('prompt-error').textContent = error.message; }
      finally {
        if (version === editorVersion && id === meetingId) {
          editorSaving = false; el('prompt-save').disabled = false; el('prompt-cancel').disabled = false; el('prompt-draft').disabled = false; el('prompt-save').textContent = 'Save shared prompt';
        }
      }
    });
    el('submit').addEventListener('click', async () => {
      if (!id || isRunning() || el('submit').disabled) return;
      const { formVersion } = state;
      const regenerate = !!state?.result;
      const previousTranscriptHash = transcription.previousTranscriptHash;
      if (regenerate) {
        const source = previousTranscriptHash ? 'the previous successful transcript' : 'the current transcript';
        const extra = state.contextSources?.length ? ' Additional sources: ' + state.contextSources.join(', ') + '.' : '';
        if (!window.confirm('Generate a new summary? This sends ' + source + ' and summary instructions to ' + el('provider').textContent + '.' + extra + ' Provider charges may apply. The previous summary is kept if generation fails.')) return;
      }
      const current = generation, meetingId = id, path = endpoint();
      const selection = override;
      resetPicker();
      requestNumber++; pending = null; busy = true; el('feedback').textContent = ''; render(); onChange();
      try {
        const value = await api(path,'POST',{ formVersion, ...(selection && { selection }), ...(regenerate && { regenerate:true }), ...(previousTranscriptHash && { previousTranscriptHash }) });
        if (current !== generation || meetingId !== id) return;
        requestNumber++; state = value;
      } catch(error) {
        if (current !== generation || meetingId !== id) return;
        if (selection || error.status === 409) state = { ...state, formVersion: undefined };
        el('feedback').className = 'error'; el('feedback').textContent = error.message;
      } finally {
        if (current === generation && meetingId === id) { busy = false; render(); onChange(); }
      }
    });
    el('copy').addEventListener('click', async () => {
      if (!state?.result) return;
      const current = generation, text = state.result.text;
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
        else {
          const textarea = document.createElement('textarea'); textarea.value = text; textarea.className = 'clipboard-buffer'; document.body.append(textarea); textarea.select();
          const copied = document.execCommand('copy'); textarea.remove(); el('copy').focus();
          if (!copied) throw Error();
        }
        if (current === generation) { el('feedback').className = 'muted'; el('feedback').textContent = 'Summary copied.'; }
      } catch {
        if (current === generation) { el('feedback').className = 'error'; el('feedback').textContent = 'Could not access the clipboard. Download Markdown or select the summary text to copy it.'; }
      }
    });
  }
  return { init, open, close, update, refresh, isRunning };
})();
