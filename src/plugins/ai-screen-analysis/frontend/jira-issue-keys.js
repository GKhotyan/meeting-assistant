import { modelLabel } from './model-settings';

const id = 'jira-issue-keys';
const endpoint = '/api/plugins/ai-screen-analysis/' + id;
const pollIntervalMs = 1000;
const requestTimeoutMs = 10000;
const statusRetryDelayMs = 2000;
const maxStatusRetries = 3;

export const jiraIssueKeys = {
  id,
  title: 'Extract Jira issue keys',
  description: 'Identify which Jira issues were open and when they appeared.',
  mount: mountJiraIssueKeys,
};

function node(tag, text = '', className = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}

function button(text, className) {
  const element = node('button', text, className);
  element.type = 'button';
  return element;
}

function count(total, unit) {
  return total + ' ' + unit + (total === 1 ? '' : 's');
}

function intervalLabel({ firstSeenUnixMs, endCaptureUnixMs, endEstimated }) {
  const [startDate, startTime] = new Date(firstSeenUnixMs).toISOString().split('T');
  const [endDate, endTime] = new Date(endCaptureUnixMs).toISOString().split('T');
  const spansDates = startDate !== endDate;
  const start = (spansDates ? startDate + ' ' : '') + startTime.slice(0, 8);
  const end = (spansDates ? endDate + ' ' : '') + endTime.slice(0, 8);
  const range = firstSeenUnixMs === endCaptureUnixMs ? start : start + '–' + end;
  return range + ' UTC' + (endEstimated ? ' (estimated end)' : '');
}

function renderStatistics(element, stats) {
  element.replaceChildren();
  if (!stats) return;
  const detail = [
    count(stats.selectedFrames, 'selected screenshot'),
    count(stats.uniqueImages, 'unique image') + ' seen',
    count(stats.cacheHits, 'cache hit'),
    count(stats.checkpointHits, 'checkpoint hit'),
  ];
  const network = [
    count(stats.attempts, 'network attempt'),
    stats.retries + (stats.retries === 1 ? ' retry' : ' retries'),
    stats.succeeded + ' successful',
    stats.failed + ' failed',
    stats.unknown + ' unknown',
  ];
  if (stats.pending) network.push(stats.pending + ' pending');
  element.append(node('p', detail.join(' · '), 'muted'), node('p', network.join(' · '), 'muted'));
  if (stats.unknown)
    element.append(node('p', 'The provider may have processed requests with an unknown outcome. Billing is unknown.', 'muted'));
}

function renderReport(element, report, meetingId) {
  element.replaceChildren();
  if (!report) return;
  element.append(node('h3', 'Saved result'), node('p', modelLabel(report), 'muted'));
  if (report.statistics) {
    const statistics = node('div');
    renderStatistics(statistics, report.statistics);
    element.append(statistics);
  } else {
    const legacy = [count(report.screenshots, 'screenshot'), count(report.requests, 'unique image')];
    if (report.duplicates) legacy.push(count(report.duplicates.screenshots + report.duplicates.crops, 'duplicate') + ' reused');
    legacy.push('Network attempt history unavailable');
    element.append(node('p', legacy.join(' · '), 'muted'));
  }
  if (!report.detections.length) {
    element.append(node('p', 'No Jira issue keys were found.'));
    return;
  }
  const intervals = report.timeline?.intervals ?? [];
  const ranges = new Map();
  for (const interval of intervals) {
    let matching = ranges.get(interval.issueKey);
    if (!matching) ranges.set(interval.issueKey, matching = []);
    matching.push(intervalLabel(interval));
  }
  if (intervals.some(interval => interval.endEstimated)) {
    element.append(node('p', 'An estimated end is the time of the next screenshot.', 'muted'));
  }
  const list = node('ul');
  for (const detection of report.detections) {
    const item = node('li');
    item.append(node('strong', detection.issueKey));
    const matching = ranges.get(detection.issueKey);
    if (matching) item.append(node('span', ' · ' + matching.join(', ')));
    const evidence = node('details');
    const screenshots = node('p', '', 'muted');
    const filePrefix = '/api/sessions/' + encodeURIComponent(meetingId) + '/files/';
    for (const { number, fileId } of detection.frames) {
      if (screenshots.hasChildNodes()) screenshots.append(', ');
      const label = 'Screenshot ' + number;
      if (fileId) {
        const link = node('a', label, 'download');
        link.href = filePrefix + encodeURIComponent(fileId);
        screenshots.append(link);
      } else {
        screenshots.append(label);
      }
    }
    evidence.append(node('summary', count(detection.frames.length, 'screenshot')), screenshots);
    item.append(evidence);
    list.append(item);
  }
  element.append(list);
}

function statusMessage(data) {
  switch (data.status) {
    case 'running': return data.progress
      ? 'Analyzing screenshots… ' + data.progress.processed + ' / ' + data.progress.total
      : 'Analyzing screenshots…';
    case 'busy': return 'Another meeting is being analyzed.';
    case 'completed': return 'Analysis complete.';
    case 'cancelled': return 'Analysis cancelled.';
    case 'interrupted': return data.canContinue
      ? 'Analysis was interrupted. Select Continue to resume.'
      : 'Analysis was interrupted. You can run it again.';
    case 'failed': return data.error || 'Analysis failed.';
    default:
      if (data.recordingInProgress) return 'Analysis is available after the recording completes.';
      if (!data.screenshotCount) return 'No ready screenshots are available.';
      if (!data.configuredModel) return 'Choose a vision model in Settings to run analysis.';
      return 'Ready to analyze.';
  }
}

function mountJiraIssueKeys({ element, meetingId, api, signal }) {
  const local = new AbortController();
  const active = AbortSignal.any([signal, local.signal]);
  const query = '?meetingId=' + encodeURIComponent(meetingId);
  const model = node('p', '', 'muted');
  const configure = node('a', 'Configure model in Settings');
  configure.href = '#settings/ai-screen-analysis';
  const screenshots = node('p', '', 'muted');
  const notice = node('p', 'The upper 30% of screenshots is sent to the configured model. Identical crops reuse the same result. The provider may charge for analysis.', 'muted');
  const estimate = node('p', '', 'muted');
  const latest = node('div');
  const run = button('Run analysis');
  const cancel = button('Cancel analysis', 'secondary');
  const reload = button('Refresh status', 'secondary');
  const actions = node('div', '', 'actions');
  actions.append(run, cancel, reload, configure);
  const status = node('p');
  status.setAttribute('role', 'status');
  const result = node('div');
  element.append(model, screenshots, notice, estimate, actions, status, latest, result);

  let data, timer, request, pendingAction, requestError;
  let statusRetries = 0;
  let renderedResult, renderedUsage;

  function render() {
    const running = data?.status === 'running';
    const busy = running || data?.status === 'busy';
    const configuredModel = data?.configuredModel;
    const message = requestError || (data ? statusMessage(data) : 'Loading analysis status…');
    if (status.textContent !== message) status.textContent = message;
    status.className = requestError || data?.status === 'failed' ? 'error' : 'muted';
    configure.hidden = !data;
    if (data) {
      model.textContent = configuredModel ? 'Vision model · ' + modelLabel(configuredModel) : 'No vision model configured.';
      const report = JSON.stringify(data.result);
      if (report !== renderedResult) {
        renderReport(result, data.result, meetingId);
        renderedResult = report;
      }
      screenshots.textContent = count(data.screenshotCount, 'ready screenshot');
      const preview = data.requestPreview;
      estimate.textContent = preview && configuredModel && data.screenshotCount && !busy
        ? 'Up to ' + count(preview.maximumRequests, 'network request') + ' before accounting for reuse. ' +
          (preview.maxRetriesPerImage ? 'Up to two retries per image on timeouts. ' : 'Automatic retries are off. ') +
          'The limit is ' + count(preview.maxAttempts, 'attempt') + ' per operation.'
        : '';
      const latestUsage = JSON.stringify(data.statistics);
      const usage = latestUsage === JSON.stringify(data.result?.statistics) && !running ? undefined : latestUsage;
      if (usage !== renderedUsage) {
        latest.replaceChildren();
        if (usage) {
          const details = node('div');
          renderStatistics(details, data.statistics);
          latest.append(node('h3', 'Latest operation'), details);
        }
        renderedUsage = usage;
      }
    }
    const runLabel = data?.canContinue ? 'Continue' : 'Run analysis';
    if (run.textContent !== runLabel) run.textContent = runLabel;
    run.disabled = !configuredModel || !data?.screenshotCount || data.recordingInProgress || busy || Boolean(pendingAction || requestError);
    cancel.hidden = !running;
    cancel.disabled = Boolean(pendingAction);
    reload.hidden = !requestError;
    reload.disabled = Boolean(request);
  }

  async function refresh(action, body) {
    if (active.aborted || pendingAction || (!action && document.hidden)) return;
    clearTimeout(timer);
    request?.abort();
    const current = new AbortController();
    request = current;
    const requestSignal = AbortSignal.any([active, current.signal, AbortSignal.timeout(requestTimeoutMs)]);
    pendingAction = action;
    let retryStatus = false;
    render();
    try {
      const snapshot = await api(endpoint + (action ? '-' + action : '') + query, action ? 'POST' : 'GET', body, requestSignal);
      if (!active.aborted && request === current) {
        data = snapshot;
        requestError = undefined;
        statusRetries = 0;
      }
    } catch (error) {
      if (!active.aborted && request === current) {
        const connectionLost = error instanceof TypeError || error.name === 'TimeoutError';
        retryStatus = connectionLost && statusRetries < maxStatusRetries;
        requestError = retryStatus
          ? 'Could not load analysis status. Retrying…'
          : (connectionLost ? 'Could not load analysis status.' : error.message || 'Could not load analysis status.');
      }
    } finally {
      if (!active.aborted && request === current) {
        request = undefined;
        pendingAction = undefined;
        render();
        if (retryStatus && !document.hidden) {
          statusRetries++;
          // A lost response to an action can still mean the server applied it. Read status before sending another action.
          timer = setTimeout(refresh, statusRetryDelayMs);
        } else if (!document.hidden && !requestError && (data?.status === 'running' || data?.status === 'busy')) {
          timer = setTimeout(refresh, pollIntervalMs);
        }
      }
    }
  }

  run.addEventListener('click', () => {
    const choice = data?.configuredModel;
    if (choice) void refresh('run', { provider: choice.id, selection: choice.selection, formVersion: data.formVersion, preview: data.requestPreview });
  }, { signal: active });
  cancel.addEventListener('click', () => void refresh('cancel', {}), { signal: active });
  reload.addEventListener('click', () => {
    statusRetries = 0;
    void refresh();
  }, { signal: active });
  active.addEventListener('abort', () => clearTimeout(timer), { once: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else if (!request) void refresh();
  }, { signal: active });
  void refresh();
  return () => local.abort();
}
