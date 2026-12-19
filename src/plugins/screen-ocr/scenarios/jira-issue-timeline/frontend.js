import { jiraIssueTimeline } from './metadata';

export function mountJiraTimeline({ element, meetingId, api, signal }) {
  const local = new AbortController();
  const active = AbortSignal.any([signal, local.signal]);
  const endpoint = '/api/plugins/screen-ocr/' + jiraIssueTimeline.id;
  const query = '?meetingId=' + encodeURIComponent(meetingId);
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Run analysis';
  button.disabled = true;
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = 'Checking OCR engine…';
  const instructions = document.createElement('a');
  instructions.href = '/screen-ocr-setup.html';
  instructions.textContent = 'Switch to the OCR image';
  instructions.hidden = true;
  const result = document.createElement('div');
  element.append(button, status, instructions, result);

  function render(report) {
    result.replaceChildren();
    if (!report) return;
    if (!report.intervals.length) {
      result.textContent = 'No Jira issues were recognized.';
      return;
    }
    const format = milliseconds => {
      const seconds = Math.floor(milliseconds / 1000);
      return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    };
    const list = document.createElement('ol');
    for (const interval of report.intervals) {
      const item = document.createElement('li');
      const start = interval.startMs - report.firstCaptureMs;
      const end = interval.endMs - report.firstCaptureMs;
      item.textContent = interval.issueKey + ' · ' + format(start) + '–' + format(end) +
        (interval.endEstimated ? ' (estimated end)' : '');
      list.append(item);
    }
    const timing = document.createElement('p');
    timing.textContent = 'Time from the first screenshot. ' + report.timingNote;
    result.append(timing, list);
  }

  let timer, pending;
  async function refresh(run = false) {
    if (active.aborted || pending || (!run && document.hidden)) return;
    clearTimeout(timer);
    pending = true;
    button.disabled = true;
    try {
      const data = await api(endpoint + (run ? '-run' : '') + query, run ? 'POST' : 'GET', run ? {} : undefined, active);
      if (active.aborted) return;
      instructions.hidden = data.engineAvailable;
      button.disabled = !data.engineAvailable || ['running', 'busy'].includes(data.status);
      status.textContent = !data.engineAvailable ? 'OCR engine unavailable. Use the optional OCR image to run analysis.' :
        ({ running: 'Analyzing screenshots… ' + data.progress?.processed + ' / ' + data.progress?.total,
          busy: 'Another meeting is being analyzed.',
          failed: data.error === 'invalid-report' ? 'The OCR engine returned an invalid report. Run the analysis again.' :
            'Analysis failed. You can try again.',
          'no-frames': 'No ready screenshots are available.' }[data.status] ||
          (data.result ? 'Analysis complete.' : 'Ready to analyze.'));
      render(data.result);
      if (!document.hidden && (data.status === 'running' || data.status === 'busy')) timer = setTimeout(refresh, 1000);
    } catch (error) {
      if (!active.aborted) status.textContent = error.message;
    } finally {
      pending = false;
    }
  }
  button.addEventListener('click', () => void refresh(true), { signal: active });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else void refresh();
  }, { signal: active });
  void refresh();
  return () => { clearTimeout(timer); local.abort(); };
}
