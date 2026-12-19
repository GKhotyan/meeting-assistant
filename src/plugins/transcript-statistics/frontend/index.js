/** A contribution owns polling, DOM, cancellation and cleanup for its active tab. */
export function mount({ element, meetingId, api, signal }) {
  const title = document.createElement('h2'); title.textContent = 'Transcript Statistics'; element.append(title);
  const status = document.createElement('p'); status.setAttribute('role', 'status'); status.textContent = 'Loading transcript statistics…'; element.append(status);
  const metrics = document.createElement('dl'); metrics.className = 'statistics-grid'; element.append(metrics);
  let disposed = false, pending = false, signature = '';
  async function refresh() {
    if (disposed || signal.aborted || document.hidden || pending) return;
    pending = true;
    try {
      const data = await api('/api/plugins/transcript-statistics/statistics?meetingId=' + encodeURIComponent(meetingId), 'GET', undefined, signal);
      if (disposed || signal.aborted) return;
      const next = JSON.stringify(data); if (signature === next) return; signature = next; metrics.replaceChildren();
      if (!data.available) status.textContent = 'Statistics are unavailable. Complete transcription first.';
      else {
        status.textContent = 'Counts describe the saved transcript. Anonymous speaker IDs do not identify participants.';
        const rows = [ ['Words', data.words], ['Segments', data.segments], ['Recognized speakers', data.speakers],
          ['Recognized segment range', data.segmentRange ? data.segmentRange.start.toFixed(2) + '–' + data.segmentRange.end.toFixed(2) + ' seconds (not meeting duration)' : null],
          ['Language', data.language], ['STT provider', data.provider], ['Model', data.model] ];
        for (const [label, value] of rows) {
          const term = document.createElement('dt'), detail = document.createElement('dd'); term.textContent = label; detail.textContent = value ?? 'Unavailable'; metrics.append(term, detail);
        }
      }
    } catch (error) { if (!disposed && !signal.aborted) { signature = ''; status.textContent = 'Statistics are unavailable. ' + error.message; } }
    finally { pending = false; }
  }
  const timer = setInterval(refresh, 2000);
  document.addEventListener('visibilitychange', refresh, { signal });
  function dispose() { disposed = true; clearInterval(timer); signal.removeEventListener('abort', dispose); }
  signal.addEventListener('abort', dispose, { once: true });
  void refresh();
  return dispose;
}
