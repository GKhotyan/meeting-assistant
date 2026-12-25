const meetingDateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
function setMeetingTime(element, value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    element.textContent = '';
    element.removeAttribute('datetime');
    return false;
  }
  element.dateTime = value;
  element.textContent = meetingDateTimeFormat.format(date);
  return true;
}

const ScheduleAutomation = (() => {
  const element = id => document.getElementById(id);
  const enabled = element('automation-enabled');
  const list = element('automation-steps');
  const picker = element('automation-step-picker');
  const add = element('automation-add');
  const feedback = element('automation-feedback');
  let steps = [], catalog = [], request, loaded = false, original;
  const label = id => id.replace(/^core:/, '').replace(':', ' / ').replaceAll('-', ' ');
  const runStates = {
    planned: 'Planned', not_started: 'Not started', queued: 'Queued', running: 'Running',
    completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted',
  };
  const savedStepTitles = {
    'core:deepgram': 'Deepgram transcription',
    'core:summary': 'Generate summary',
    'screen-ocr:analyze': 'Screen OCR',
    'ai-screen-analysis:analyze': 'AI Screen Analysis',
    'jira:issues': 'Fetch Jira issues from screenshots',
    'outgoing-webhooks:send': 'Send summary to n8n',
  };
  const savedChoiceTitles = {
    'jira-issue-timeline': 'Jira issue timeline',
    'jira-issue-keys': 'Extract Jira issue keys',
  };
  let historyKey;

  function runStepTitle(id, choice) {
    const descriptor = catalog.find(item => item.id === id);
    const title = descriptor?.title ?? savedStepTitles[id] ?? label(id);
    if (!choice) return title;
    const scenario = descriptor?.choices?.find(item => item.id === choice)?.title ?? savedChoiceTitles[choice] ?? label(choice);
    return title + ' (' + scenario + ')';
  }

  function appendTime(parent, prefix, value) {
    const time = document.createElement('time');
    if (!setMeetingTime(time, value)) return;
    const line = document.createElement('span');
    line.append(prefix + ' ', time);
    parent.append(line);
  }

  function runStepRow(step, expanded) {
    const row = document.createElement('li');
    const heading = document.createElement('div');
    heading.className = 'automation-step-heading';
    const title = document.createElement('strong');
    title.textContent = runStepTitle(step.id, step.choice);
    const badge = document.createElement('span');
    badge.className = 'meeting-state';
    badge.dataset.status = step.status;
    badge.textContent = runStates[step.status];
    heading.append(title, badge);
    const timing = document.createElement('div');
    timing.className = 'automation-step-timing muted';
    appendTime(timing, 'Started', step.startedAt);
    appendTime(timing, 'Ended', step.endedAt);
    row.append(heading, timing);

    const fields = [
      ['Provider', step.provider], ['Model', step.model], ['Reasoning effort', step.effort],
      ['Language', step.language],
      ['Speaker diarization', typeof step.diarize === 'boolean' ? (step.diarize ? 'Enabled' : 'Disabled') : ''],
      ['Instructions version', step.instructionsRevision?.slice(0, 12)],
      ['Step ID', step.id], ['Scenario ID', step.choice],
    ].filter(([, value]) => value);
    const details = document.createElement('details');
    details.className = 'automation-step-technical';
    details.open = expanded;
    const disclosure = document.createElement('summary');
    disclosure.textContent = 'Technical details';
    const metadata = document.createElement('dl');
    for (const [name, value] of fields) {
      const term = document.createElement('dt');
      const description = document.createElement('dd');
      term.textContent = name;
      description.textContent = value;
      metadata.append(term, description);
    }
    details.append(disclosure, metadata);
    row.append(details);
    return row;
  }

  const action = (name, description, listener) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = name;
    button.setAttribute('aria-label', description);
    button.addEventListener('click', listener);
    return button;
  };
  function render() {
    const selected = picker.value;
    list.replaceChildren();
    for (const [index, step] of steps.entries()) {
      const row = document.createElement('li');
      const descriptor = catalog.find(item => item.id === step.id);
      const name = descriptor?.title ?? label(step.id);
      const title = document.createElement('strong');
      title.textContent = name;
      row.append(title);
      if (descriptor?.choices && !descriptor.planned) {
        const scenario = document.createElement('label');
        scenario.textContent = 'Scenario';
        const select = document.createElement('select');
        if (!descriptor.choices.some(item => item.id === step.choice))
          select.add(new Option((step.choice ?? 'Scenario') + ' (unavailable)', step.choice, true, true));
        for (const item of descriptor.choices) select.add(new Option(item.title, item.id));
        select.value = step.choice ?? '';
        select.addEventListener('change', () => { step.choice = select.value; });
        scenario.append(select);
        row.append(scenario);
      } else if (loaded && (!descriptor || descriptor.planned)) {
        const state = document.createElement('span');
        state.className = 'muted';
        state.textContent = descriptor?.planned ? 'Planned' : step.choice ? step.choice + ' · Unavailable' : 'Unavailable';
        row.append(state);
      }
      const controls = document.createElement('div');
      controls.className = 'actions';
      const move = offset => {
        const destination = index + offset;
        [steps[index], steps[destination]] = [steps[destination], steps[index]];
        render();
        list.children[destination].querySelector('button:not(:disabled)')?.focus();
      };
      const up = action('↑', 'Move ' + name + ' up', () => move(-1));
      const down = action('↓', 'Move ' + name + ' down', () => move(1));
      up.disabled = index === 0;
      down.disabled = index === steps.length - 1;
      controls.append(up, down, action('Remove', 'Remove ' + name, () => {
        steps.splice(index, 1);
        render();
        picker.focus();
      }));
      row.append(controls);
      list.append(row);
    }
    const options = catalog.filter(item => !steps.some(step => step.id === item.id));
    const runnable = options.filter(item => !item.planned);
    picker.replaceChildren(...options.map(item => Object.assign(
      new Option(item.planned ? item.title + ' (planned)' : item.title, item.id), { disabled: !!item.planned }
    )));
    picker.value = runnable.some(item => item.id === selected) ? selected : runnable[0]?.id ?? '';
    picker.disabled = !options.length;
    add.disabled = !runnable.length;
    element('schedule-automation-state').textContent = enabled.checked ? 'On' : 'Off';
  }
  enabled.addEventListener('change', render);
  window.addEventListener('plugins-changed', () => {
    if (!element('panel-schedule').hidden)
      void ScheduleAutomation.refresh();
  });
  add.addEventListener('click', () => {
    const selection = catalog.find(item => item.id === picker.value);
    if (!selection || selection.planned || steps.some(step => step.id === selection.id)) return;
    steps.push({ id: selection.id, ...(selection.choices ? { choice: selection.choices[0].id } : {}) });
    render();
    list.lastElementChild.querySelector('select, button:not(:disabled)')?.focus();
  });
  return {
    reset(config) {
      enabled.checked = !!config?.enabled;
      steps = (config?.steps ?? []).map(step => ({ ...step }));
      original = JSON.stringify({ enabled: enabled.checked, steps });
      feedback.hidden = true;
      element('schedule-automation').open = enabled.checked;
      render();
    },
    async refresh() {
      request?.abort();
      const current = request = new AbortController();
      try {
        const result = await api('/api/schedules/automation-steps', 'GET', undefined, current.signal);
        if (current.signal.aborted) return;
        const changed = !loaded || JSON.stringify(catalog) !== JSON.stringify(result.steps);
        catalog = result.steps;
        loaded = true;
        feedback.hidden = true;
        if (changed) {
          render();
          window.dispatchEvent(new Event('automation-catalog-changed'));
        }
      } catch {
        if (current.signal.aborted) return;
        feedback.textContent = 'Available automation steps could not be loaded.';
        feedback.hidden = false;
      }
    },
    describe(config) {
      if (!config?.enabled) return 'Automation: Off';
      const names = config.steps.map(step => {
        const descriptor = catalog.find(item => item.id === step.id);
        const choice = descriptor?.choices?.find(item => item.id === step.choice);
        const scenario = step.choice ? ' (' + (choice?.title ?? label(step.choice)) + ')' : '';
        const unavailable = loaded && (!descriptor || descriptor.planned || (step.choice && !choice)) ? ' [Unavailable]' : '';
        return (descriptor?.title ?? label(step.id)) + scenario + unavailable;
      });
      return 'Automation: ' + names.join(' → ');
    },
    payload() {
      const automation = { enabled: enabled.checked, steps };
      return JSON.stringify(automation) === original ? {} : { automation };
    },
    setBusy(busy) { element('automation-controls').disabled = busy; },
    renderRun(run) {
      const status = element('meeting-automation');
      const history = element('automation-history');
      history.hidden = !run?.steps?.length;
      if (history.hidden) history.open = false;
      status.hidden = !run;
      if (!run) {
        historyKey = undefined;
        history.querySelector('ol').replaceChildren();
        return;
      }

      const problemStep = run.steps?.find(step => ['failed', 'interrupted'].includes(step.status));
      const current = problemStep?.id ?? run.currentStep;
      const choice = problemStep?.choice ?? run.steps?.find(step => step.id === current)?.choice;
      const message = ['Automation', runStates[run.status], current && runStepTitle(current, choice), run.error]
        .filter(Boolean).join(' · ');
      if (status.textContent !== message) status.textContent = message;
      status.classList.toggle('error', ['failed', 'interrupted', 'not_started'].includes(run.status));
      if (history.hidden) return;

      const key = JSON.stringify([run.plannedAt, run.scheduleRevision, run.steps]);
      if (key === historyKey) return;
      historyKey = key;
      const planned = element('automation-planned');
      planned.replaceChildren();
      appendTime(planned, 'Planned', run.plannedAt);
      if (run.scheduleRevision) {
        const revision = document.createElement('span');
        revision.textContent = 'Schedule version ' + run.scheduleRevision.slice(0, 12);
        planned.append(revision);
      }
      const rows = history.querySelector('ol');
      rows.replaceChildren(...run.steps.map((step, index) =>
        runStepRow(step, !!rows.children[index]?.querySelector('details[open]'))));
    },
  };
})();
