const ScheduleAutomation = (() => {
  const element = id => document.getElementById(id);
  const enabled = element('automation-enabled');
  const list = element('automation-steps');
  const picker = element('automation-step-picker');
  const add = element('automation-add');
  const feedback = element('automation-feedback');
  let steps = [], catalog = [], request, loaded = false, original;
  const label = id => id.replace(/^core:/, '').replace(':', ' / ').replaceAll('-', ' ');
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
      history.hidden = !run?.steps;
      if (history.hidden) history.open = false;
      status.hidden = !run;
      if (!run) return;
      const labels = { planned: 'Planned', not_started: 'Not started', queued: 'Queued', running: 'Running', completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted' };
      const message = 'Automation · ' + labels[run.status] + (run.currentStep ? ' · ' + label(run.currentStep) : '') +
        (run.error ? ' · ' + run.error : '');
      if (status.textContent !== message) status.textContent = message;
      status.classList.toggle('error', ['failed', 'interrupted', 'not_started'].includes(run.status));
      if (run.steps) {
        history.querySelector('p').textContent = ['Planned ' + new Date(run.plannedAt).toLocaleString(),
          run.scheduleRevision && 'Schedule version ' + run.scheduleRevision.slice(0, 12)].filter(Boolean).join(' · ');
        history.querySelector('ol').replaceChildren(...run.steps.map(step => {
          const item = document.createElement('li');
          item.textContent = [label(step.id), step.choice, labels[step.status], step.provider, step.model,
            step.effort, step.language, step.instructionsRevision && 'Instructions ' + step.instructionsRevision.slice(0, 12),
            step.startedAt && new Date(step.startedAt).toLocaleString(),
            step.endedAt && new Date(step.endedAt).toLocaleString()].filter(Boolean).join(' · ');
          return item;
        }));
      }
    },
  };
})();
