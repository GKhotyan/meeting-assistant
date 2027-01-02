const $ = (id) => document.getElementById(id);
let activeId = null;
let latestSessions = [];
const meetingsPerPage = 10;
let meetingsPage = 1;
let activeSession = null;
let busy = false;
const deleting = new Set();
let schedules = [];
let recordPreset = null;
let editingScheduleId = null;
let scheduleBusy = false;
let renderedSessionsKey = null;
let renderedSchedulesKey = null;
const dayNames = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const modeNames = { video: "Full video", screenshots: "Screenshots", audio: "Audio only" };
const labels = {
  queued: "Starting",
  joining: "Joining",
  waiting: "Waiting for admission",
  retrying: "Waiting to retry",
  recording: "Recording",
  stopping: "Saving and leaving",
  completed: "Completed",
  failed: "Failed",
  interrupted: "Interrupted",
};
async function api(path, method = "GET", body, signal) {
  const response = await fetch(path, {
    signal,
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(Error(data.error || "Request failed"), {status: response.status});
  return data;
}
function formatRecordingBytes(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + " KiB";
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + " MiB";
  return (bytes / 1024 ** 3).toFixed(1) + " GiB";
}
async function loadRecordingCapacity(signal) {
  const hint = $("record-space");
  hint.textContent = "";
  hint.className = "muted";
  try {
    const { availableBytes, minimumStartBytes } = await api("/api/recording-space", "GET", undefined, signal);
    if (signal.aborted || !Number.isFinite(availableBytes) || !Number.isFinite(minimumStartBytes)) return;
    if (availableBytes < minimumStartBytes) hint.className = "error";
    hint.textContent = formatRecordingBytes(availableBytes) + " free on the recordings volume. Starting requires " +
      formatRecordingBytes(minimumStartBytes) + ".";
  } catch {
    if (!signal.aborted) hint.textContent = "Could not check free space on the recordings volume.";
  }
}
function notice(text, error = false) {
  const inDrawer = $("record-dialog").open;
  $("notice").textContent = inDrawer ? "" : text;
  $("notice").className = error ? "error" : "";
  $("record-notice").textContent = inDrawer ? text : "";
  $("record-notice").hidden = !inDrawer || !text;
  $("record-notice").className = error ? "error" : "muted";
}
function duration(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  return (hours ? String(hours).padStart(2, "0") + ":" : "") + String(Math.floor(seconds / 60) % 60).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
}
function retryLabel(nextRetryAt) {
  const remaining = Math.max(0, Math.ceil((Date.parse(nextRetryAt) - Date.now()) / 1000));
  return remaining ? "Retry in " + remaining + "s" : "Retry starting…";
}
function updateTimer() {
  if (activeSession) {
    $("active-timer").textContent = duration(Date.now() - Date.parse(activeSession.createdAt));
    if (activeSession.status === "retrying" && activeSession.nextRetryAt)
      $("active-status").textContent = retryLabel(activeSession.nextRetryAt);
  }
  for (const element of document.querySelectorAll(".retry-countdown"))
    element.textContent = retryLabel(element.dataset.nextRetryAt);
}
// Keep manifests only for expanded cards on the current page.
const expandedMeetings = new Map();
function forgetDetails(id) {
  expandedMeetings.get(id)?.request.abort();
  expandedMeetings.delete(id);
}
function loadDetails(card) {
  if (Array.isArray(card.files)) return; // Older servers return the full list.
  const previous = expandedMeetings.get(card.id);
  if (previous && previous.version === card.detailVersion) return;
  previous?.request.abort();
  const entry = { version: card.detailVersion, request: new AbortController(), data: previous?.data };
  expandedMeetings.set(card.id, entry);
  const signal = AbortSignal.any([entry.request.signal, AbortSignal.timeout(30000)]);
  void api("/api/sessions/" + encodeURIComponent(card.id), "GET", undefined, signal)
    .then(data => { entry.data = data; })
    .catch(() => { entry.data = { error: "Could not load meeting details. Close and reopen Details to retry." }; })
    .finally(() => {
      if (expandedMeetings.get(card.id) !== entry) return;
      renderedSessionsKey = null;
      render(latestSessions);
    });
}
function render(sessions) {
  latestSessions = sessions;
  activeSession = sessions.find(s => !["completed", "failed", "interrupted"].includes(s.status)) || null;
  $("active-session").hidden = !activeSession;
  if (activeSession) {
    $("active-name").textContent = activeSession.meetingName || "Meeting";
    $("active-status").textContent = labels[activeSession.status] || activeSession.status;
    updateTimer();
  }
  $("meeting-count").textContent = sessions.length;
  const query = $("meeting-search").value.trim().toLocaleLowerCase("en-US");
  const matchingSessions = sessions.filter(s => [s.meetingName || "Meeting", s.botName, s.id].join(" ").toLocaleLowerCase("en-US").includes(query));
  $("result-count").textContent = matchingSessions.length;
  const pageCount = Math.max(1, Math.ceil(matchingSessions.length / meetingsPerPage));
  meetingsPage = Math.min(meetingsPage, pageCount);
  const visibleSessions = matchingSessions.slice((meetingsPage - 1) * meetingsPerPage, meetingsPage * meetingsPerPage);
  $("meetings-pagination").hidden = pageCount <= 1;
  $("meetings-page").textContent = "Page " + meetingsPage + " of " + pageCount;
  $("meetings-previous").disabled = meetingsPage === 1;
  $("meetings-next").disabled = meetingsPage === pageCount;
  activeId =
    sessions.find(
      (s) => !["completed", "failed", "interrupted"].includes(s.status),
    )?.id || null;
  $("start").disabled = busy || !!activeId;
  $("stop").disabled = busy || !activeId;
  for (const id of expandedMeetings.keys()) {
    if (!visibleSessions.some(s => s.id === id)) forgetDetails(id);
  }
  const renderKey = JSON.stringify([visibleSessions, [...deleting], query, meetingsPage]);
  if (renderKey === renderedSessionsKey) return;
  const scrollPosition = { x: window.scrollX, y: window.scrollY };
  const screenshotState = new Map(
    [...$("sessions").querySelectorAll("details.screenshots")].map(details =>
      [details.dataset.sessionId, { open: details.open, scrollTop: details.querySelector(".screenshot-list").scrollTop }]),
  );
  const detailState = new Map(
    [...$("sessions").querySelectorAll(".meeting-details-toggle")].map(button =>
      [button.dataset.sessionId, { open: button.getAttribute("aria-expanded") === "true", focused: button === document.activeElement }]),
  );
  const attemptState = new Map(
    [...$("sessions").querySelectorAll("details.attempts")].map(details =>
      [details.dataset.sessionId, { open: details.open, focused: details.querySelector("summary") === document.activeElement }]),
  );
  // Build off the page so layout never sees a partly rebuilt meeting list.
  const content = document.createDocumentFragment();
  if (!visibleSessions.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    const symbol = document.createElement("span"), title = document.createElement("h3"), description = document.createElement("p");
    symbol.className = "empty-symbol";
    symbol.setAttribute("aria-hidden", "true");
    symbol.textContent = "▤";
    title.textContent = query ? "No matching meetings" : "Your next conversation starts here";
    description.textContent = query ? "Try a different meeting name or clear your search." : "Record your first meeting. We'll keep the files ready for you here.";
    empty.append(symbol, title, description);
    content.append(empty);
  }
  for (const item of visibleSessions) {
    const expanded = expandedMeetings.get(item.id);
    const s = { files: [], ...expanded?.data, ...item };
    const card = document.createElement("article"),
      title = document.createElement("a"),
      meta = document.createElement("p"),
      state = document.createElement("span");
    title.textContent = s.meetingName || "Meeting";
    title.href = "#meeting/" + encodeURIComponent(s.id) + "/recording";
    title.className = "meeting-title";
    card.className = "meeting-card";
    card.addEventListener("click", event => {
      if (event.target.closest("a,button,input,select,summary,details,audio,video") || window.getSelection()?.toString()) return;
      location.hash = title.hash;
    });
    state.textContent = labels[s.status] || s.status;
    state.className = "badge " + s.status;
    const heading = document.createElement("div");
    heading.className = "meeting-heading";
    heading.append(title, state);
    meta.className = "muted meeting-meta";
    const date = document.createElement("time");
    date.dateTime = s.createdAt;
    date.className = "meeting-date";
    date.textContent = new Date(s.createdAt).toLocaleDateString("en-US");
    meta.append(date, " · " + new Date(s.createdAt).toLocaleTimeString("en-US") + " · " + s.botName);
    card.append(heading, meta);
    if (item.recoveryWarning) {
      const warning = document.createElement("p");
      warning.className = "error";
      warning.textContent = item.recoveryWarning;
      card.append(warning);
    }
    const results = document.createElement("div");
    results.className = "meeting-results";
    const secondary = document.createElement("div");
    secondary.className = "meeting-details";
    secondary.id = "meeting-details-" + s.id;
    secondary.hidden = !detailState.get(s.id)?.open;
    const technical = document.createElement("p");
    technical.className = "muted meeting-technical";
    technical.textContent = "ID: " + s.id;
    if (s.endedAt) technical.textContent += " · " + duration(Date.parse(s.endedAt) - Date.parse(s.createdAt)) + " elapsed";
    secondary.append(technical);
    if (!s.files.length && expanded && !expanded.data) secondary.append("Loading meeting details…");
    const transcriptStatus = document.createElement("a");
    const transcription = s.transcription?.status || "idle";
    transcriptStatus.className = "transcription-link " + transcription;
    transcriptStatus.href = "#meeting/" + encodeURIComponent(s.id) + "/transcription";
    transcriptStatus.textContent = { idle: "No transcript", processing: "Transcribing…", completed: "Transcript ready", failed: "Transcription failed", interrupted: "Transcription interrupted" }[transcription] || "No transcript";
    if (s.transcription?.invalidTranscript) transcriptStatus.textContent = "Transcript unavailable";
    if (s.transcription?.hasPreviousTranscript) transcriptStatus.textContent += " · Previous transcript available";
    results.append(transcriptStatus);
    const summaryStatus = document.createElement("a");
    const summaryState = s.summary?.status || "idle";
    summaryStatus.className = "transcription-link " + summaryState;
    summaryStatus.href = "#meeting/" + encodeURIComponent(s.id) + "/summary";
    summaryStatus.textContent = s.summary?.stale ? "Summary needs updating" : { idle: "No summary", processing: "Generating summary…", completed: "Summary ready", failed: "Summary failed", interrupted: "Summary interrupted" }[summaryState] || "No summary";
    results.append(" · ", summaryStatus);
    card.append(results);
    if (Array.isArray(s.attempts)) {
      const details = document.createElement("details");
      details.className = "attempts" + (s.attempts.some(attempt => attempt.outcome === "failed") ? " has-failures" : "");
      details.dataset.sessionId = s.id;
      details.open = attemptState.get(s.id)?.open || false;
      const summary = document.createElement("summary");
      summary.textContent = "Attempts: " + s.attempts.length + "/4";
      const history = document.createElement("ol");
      history.className = "attempt-history";
      const outcomes = { connecting: "Connecting", connected: "Connected", failed: "Failed", cancelled: "Cancelled" };
      for (const attempt of s.attempts) {
        const entry = document.createElement("li"), heading = document.createElement("p");
        heading.textContent = "Attempt " + attempt.number + " · " + (outcomes[attempt.outcome] || attempt.outcome) + " · " + new Date(attempt.startedAt).toLocaleString("en-US");
        if (attempt.endedAt) heading.textContent += " → " + new Date(attempt.endedAt).toLocaleTimeString("en-US");
        entry.append(heading);
        if (attempt.error) {
          const error = document.createElement("pre");
          error.className = "error attempt-error";
          error.textContent = attempt.error;
          entry.append(error);
        }
        history.append(entry);
      }
      if (!s.attempts.length) {
        const pending = document.createElement("p");
        pending.className = "muted";
        pending.textContent = "Waiting to start the first connection attempt.";
        details.append(summary, pending);
      } else details.append(summary, history);
      secondary.append(details);
      const connected = s.attempts.find(attempt => attempt.outcome === "connected");
      if (connected) {
        const result = document.createElement("p");
        result.className = "muted attempt-result";
        result.textContent = "Connected on attempt " + connected.number;
        secondary.append(result);
      }
    }
    if (s.status === "retrying" && s.nextRetryAt) {
      const countdown = document.createElement("p");
      countdown.className = "muted retry-countdown";
      countdown.dataset.nextRetryAt = s.nextRetryAt;
      countdown.textContent = retryLabel(s.nextRetryAt);
      secondary.append(countdown);
    }
    if (s.error) {
      const error = document.createElement("p");
      error.textContent = s.error;
      error.className = "error";
      secondary.append(error);
    }
    function downloadLink(file) {
      const link = document.createElement("a");
      link.textContent =
        (file.kind === "audio" ? "↓ Audio" : file.kind === "screenshot" ? "↓ Screenshot " + new Date(file.startedAtMs).toLocaleTimeString("en-US") : "↓ Screen video") +
        " · " +
        (file.bytes / 1024 / 1024).toFixed(1) +
        " MB";
      link.href =
        "/api/sessions/" +
        encodeURIComponent(s.id) +
        "/files/" +
        encodeURIComponent(file.id);
      link.className = "download";
      return link;
    }
    const media = document.createElement("div");
    media.className = "recording-media";
    for (const kind of ["audio", "screen"]) {
      for (const file of s.files.filter(file => file.kind === kind)) {
        media.append(downloadLink(file));
      }
    }
    if (media.childElementCount) secondary.append(media);
    const shots = s.files.filter(file => file.kind === "screenshot");
    if (shots.length) {
      const details = document.createElement("details");
      details.className = "screenshots";
      details.dataset.sessionId = s.id;
      details.open = screenshotState.get(s.id)?.open || false;
      const summary = document.createElement("summary");
      summary.textContent = "Screenshots · " + shots.length;
      const list = document.createElement("div");
      list.className = "screenshot-list";
      for (const file of shots) list.append(downloadLink(file));
      details.append(summary, list);
      secondary.append(details);
    }
    if (["interrupted", "failed"].includes(s.status)) {
      const p = document.createElement("p");
      p.className = "muted";
      p.textContent =
        "Available recording chunks and logs are saved in this session’s folder.";
      secondary.append(p);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "delete-session";
    remove.textContent = deleting.has(s.id) ? "Deleting…" : "Delete recording";
    remove.disabled = !!s.recoveryWarning || deleting.has(s.id) || s.transcription?.status === "processing" || !["completed", "failed", "interrupted"].includes(s.status);
    remove.addEventListener("click", async () => {
      if (deleting.has(s.id)) return;
      if (!window.confirm(
        "Permanently delete this meeting’s entire recording folder, including recovery chunks, transcript, summary and all other files?\n\n" +
        "This also deletes local OCR and AI screen results, Jira issue copies and update drafts. " +
        "Project answer history, webhook delivery records and external copies will remain. This cannot be undone."
      )) return;
      deleting.add(s.id);
      render(latestSessions);
      try {
        await api("/api/sessions/" + encodeURIComponent(s.id), "DELETE", {});
        notice("Deleted the recording folder, screen reports, Jira issue copies and drafts. Project history, webhook delivery records and external copies remain.");
      } catch (e) {
        notice(e.message, true);
      } finally {
        deleting.delete(s.id);
        await refresh(true);
        render(latestSessions);
      }
    });
    const actions = document.createElement("div");
    actions.className = "meeting-actions";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "secondary meeting-details-toggle";
    toggle.dataset.sessionId = s.id;
    toggle.setAttribute("aria-controls", secondary.id);
    function updateDetails() {
      toggle.setAttribute("aria-expanded", String(!secondary.hidden));
      toggle.textContent = secondary.hidden ? "Details ▾" : "Details ▴";
    }
    updateDetails();
    toggle.addEventListener("click", () => {
      secondary.hidden = !secondary.hidden;
      updateDetails();
      if (secondary.hidden) {
        forgetDetails(s.id);
        if (!Array.isArray(item.files)) secondary.replaceChildren();
      }
      else if (!Array.isArray(item.files)) {
        secondary.replaceChildren("Loading meeting details…");
        void loadDetails(item);
      }
    });
    actions.append(toggle, remove);
    card.append(actions, secondary);
    content.append(card);
  }
  $("sessions").replaceChildren(content);
  for (const details of $("sessions").querySelectorAll("details.screenshots")) {
    details.querySelector(".screenshot-list").scrollTop = screenshotState.get(details.dataset.sessionId)?.scrollTop || 0;
  }
  for (const details of $("sessions").querySelectorAll("details.attempts")) {
    if (attemptState.get(details.dataset.sessionId)?.focused)
      details.querySelector("summary").focus({ preventScroll: true });
  }
  for (const button of $("sessions").querySelectorAll(".meeting-details-toggle")) {
    if (detailState.get(button.dataset.sessionId)?.focused) button.focus({ preventScroll: true });
  }
  window.scrollTo(scrollPosition.x, scrollPosition.y);
  renderedSessionsKey = renderKey;
}
let cardsTag, pendingRefresh, refreshAgain = false;
async function fetchCards(signal) {
  const headers = cardsTag ? { "If-None-Match": cardsTag } : {};
  const response = await fetch("/api/sessions?view=cards", { headers, signal });
  if (response.status === 304) return;
  if (!response.ok) throw Error("Could not load meetings.");
  return { data: await response.json(), tag: response.headers.get("ETag") };
}
async function refreshWorkspace() {
  try {
    const signal = AbortSignal.timeout(30000);
    const [cards, rules] = await Promise.allSettled([fetchCards(signal), api("/api/schedules", "GET", undefined, signal)]);
    if (cards.status === "rejected" || rules.status === "rejected") throw Error("Refresh failed");
    const data = cards.value?.data;
    if (data) {
      const archive = $("archive-warning");
      const readOnly = Boolean(data.readOnly);
      archive.hidden = !readOnly;
      archive.textContent = readOnly ? "Read-only archive. " + data.readOnly : "";
      document.body.classList.toggle("archive-only", readOnly);
      for (const id of ["record-meeting", "tab-projects", "tab-schedule", "tab-settings"])
        $(id).hidden = readOnly;
      if (readOnly && $("panel-meeting").hidden && $("panel-now").hidden) navigateTab("now");
      const warning = $("recording-conflicts");
      warning.hidden = !data.conflicts?.length;
      warning.textContent = warning.hidden ? "" : "Duplicate meeting IDs. Access and deletion are blocked for " +
        data.conflicts.map(({id, folders}) => id + " (" + folders + " folders)").join(", ") +
        ". Review the recording folders manually and restart the server after resolving the conflicts.";
      render(data.sessions);
      cardsTag = cards.value.tag;
      for (const card of data.sessions) {
        if (expandedMeetings.has(card.id)) loadDetails(card);
      }
    } else {
      render(latestSessions);
    }
    schedules = rules.value.schedules;
    renderSchedules();
    $("connection").textContent = "Connected";
    $("connection").dataset.connected = "true";
    $("schedule-count").textContent = schedules.filter(rule => rule.enabled).length;
  } catch (e) {
    $("connection").textContent = "Disconnected";
    $("connection").dataset.connected = "false";
  }
}

function refresh(afterMutation = false) {
  if (pendingRefresh) {
    if (afterMutation) refreshAgain = true;
    return pendingRefresh;
  }
  pendingRefresh = (async () => {
    try {
      do {
        refreshAgain = false;
        await refreshWorkspace();
      } while (refreshAgain);
    } finally { pendingRefresh = null; }
  })();
  return pendingRefresh;
}

function navigateTab(name) {
  const hash = name === "now" ? "" : "#" + name;
  if (location.hash !== hash) location.hash = hash;
  else MeetingView.route();
}
const workspaceTabs = ["now", "projects", "schedule", "settings"];
const settingsNavigation = $("settings-navigation");
const settingsLinks = [...settingsNavigation.querySelectorAll("a")];
const settingsCards = [...$("panel-settings").querySelectorAll("[data-settings-section]")];
let settingsTarget = null;
function setSettingsExpanded(expanded) {
  $("tab-settings").setAttribute("aria-expanded", String(expanded));
  settingsNavigation.hidden = !expanded;
  if (!expanded) settingsTarget = null;
}
function scrollToSettingsTarget() {
  const target = settingsTarget && $(settingsTarget);
  if (!target) return;
  settingsTarget = null;
  target.scrollIntoView({ block: "nearest" });
}
function openSettings(destination) {
  const model = ["deepgram", "whisper", "gigaam"].includes(destination);
  const section = model ? "transcription" : settingsLinks.some(link => link.hash === "#settings/" + destination)
    ? destination : "plugins";
  switchTab("settings", section);
  window.scrollTo(0, 0);
  if (destination && destination !== section) {
    settingsTarget = model ? destination + "-form" : "plugin-settings-" + destination;
    scrollToSettingsTarget();
  }
}
window.addEventListener("plugins-changed", scrollToSettingsTarget);
settingsNavigation.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  setSettingsExpanded(false);
  $("tab-settings").focus();
});
function switchTab(name, settingsSection = "plugins") {
  if (!$("archive-warning").hidden) name = "now";
  if (name === "schedule") {
    void SummaryInstructions.refreshProvider();
    void ScheduleAutomation.refresh();
  }
  window.MeetingView?.close();
  $("panel-meeting").hidden = true;
  $("meeting-back").hidden = true;
  $("workspace-eyebrow").hidden = false;
  $("page-description").hidden = false;
  $("meeting-header-info").hidden = true;

  const titles = { projects: ["Projects", ""], now: ["Meetings", "Every conversation, ready to revisit."], schedule: ["Schedule", "Make room for the conversations that matter."], settings: ["Settings", ""] };
  $("page-title").textContent = titles[name][0];
  $("page-description").textContent = titles[name][1];
  for (const id of workspaceTabs) {
    const selected = id === name;
    $("tab-" + id).setAttribute("aria-selected", String(selected));
    $("tab-" + id).tabIndex = selected ? 0 : -1;
    $("panel-" + id).hidden = !selected;
  }
  settingsTarget = null;
  setSettingsExpanded(name === "settings");
  if (name === "settings") {
    for (const card of settingsCards) card.hidden = card.dataset.settingsSection !== settingsSection;
    for (const link of settingsLinks) {
      if (link.hash === "#settings/" + settingsSection) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
  }
  window.PluginUI?.settingsVisible(name === "settings" && settingsSection === "plugins");
  window.CompatibleModelSettings?.settingsVisible(name === "settings" && settingsSection === "ai");
  if (name === "settings" && settingsSection === "llm-statistic") void LLMStatistic.refresh();
}
for (const name of workspaceTabs) {
  $("tab-" + name).addEventListener("click", () => {
    if (name === "settings" && !$("panel-settings").hidden) setSettingsExpanded(settingsNavigation.hidden);
    else navigateTab(name);
  });
  $("tab-" + name).addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const tabs = workspaceTabs;
    const direction = ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1;
    const target = event.key === "Home" ? "now" : event.key === "End" ? "settings" : tabs[(tabs.indexOf(name) + direction + tabs.length) % tabs.length];
    if (target !== name) navigateTab(target);
    $("tab-" + target).focus();
  });
}
function scheduleDate(value, zone) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(value));
}
const scheduleJira = (() => {
  const enabled = $("schedule-jira-enabled"), element = $("schedule-jira-fields"), project = $("schedule-project");
  let request, form, saved, available, savedProject, renderedProject;
  async function render(projectId, config, loadStatuses = false) {
    request?.abort();
    form = undefined;
    renderedProject = projectId;
    const active = available = PluginUI.isActive("jira");
    $("schedule-jira").hidden = !active && !saved;
    element.hidden = !enabled.checked;
    element.replaceChildren();
    if (!enabled.checked) return;
    if (!active) {
      element.textContent = "Unavailable · Enable Jira Cloud in Settings or turn this option off.";
      return;
    }
    request = new AbortController();
    const { signal } = request;
    element.textContent = "Loading…";
    try {
      const { mountSchedule } = await import("/plugins/jira.js");
      if (signal.aborted) return;
      const value = await mountSchedule({ element, api, signal, projectId, saved: config, loadStatuses });
      if (!signal.aborted) form = value;
    } catch (error) {
      if (!signal.aborted) element.textContent = error.message;
    }
  }
  enabled.addEventListener("change", () => {
    element.hidden = !enabled.checked;
    if (!enabled.checked) {
      if (!form) request?.abort();
      return;
    }
    if (form && project.value === renderedProject && available === PluginUI.isActive("jira")) void form.loadStatuses(true);
    else void render(project.value, project.value === savedProject ? saved : undefined, true);
  });
  project.addEventListener("change", () => void render(project.value, undefined, true));
  window.addEventListener("plugins-changed", () => {
    if (!$("schedule-form").hidden && available !== PluginUI.isActive("jira"))
      void render(project.value, project.value === savedProject ? saved : undefined);
  });
  return {
    reset(rule) {
      saved = rule?.jiraAdditional;
      savedProject = rule?.projectId;
      enabled.checked = !!saved?.enabled;
      void render(rule?.projectId, saved);
    },
    payload() {
      if (!enabled.checked) return saved ? { jiraAdditional: null } : {};
      if (!available && saved && project.value === savedProject) return {};
      if (!form) throw Error("Review the Jira project and filter before saving.");
      return { jiraAdditional: form.value() };
    },
  };
})();

function editSchedule(rule) {
  editingScheduleId = rule?.id || null;
  $("schedule-form").reset();
  void Projects.fillSelect($("schedule-project"), rule?.projectId, $("schedule-project-feedback"));
  $("schedule-name").value = rule?.name || "";
  $("schedule-url").value = rule?.meetingUrl || "";
  $("schedule-bot").value = rule?.botName ?? "Engineering Assistant";
  $("schedule-time").value = rule?.time || "10:00";
  $("schedule-zone").value = rule?.timeZone || "Europe/Moscow";
  $("schedule-mode").value = rule?.recordingMode || "video";
  SummaryInstructions.reset(rule?.summaryPrompt || "", rule?.summaryModel, rule?.issueInsightsModel);
  ScheduleAutomation.reset(rule?.automation);
  scheduleJira.reset(rule);
  void ScheduleAutomation.refresh();
  for (const input of document.querySelectorAll('input[name="weekday"]')) {
    input.checked = (rule?.weekdays || []).includes(Number(input.value));
  }
  $("schedule-editor-title").textContent = rule ? "Edit recurring meeting" : "Add recurring meeting";
  $("save-schedule").textContent = rule ? "Save changes" : "Save meeting";
  if (!rule) $("schedule-editor-home").append($("schedule-form"));
  $("schedule-form").hidden = false;
  $("add-schedule").hidden = true;
  renderSchedules();
  $("schedule-name").focus();
}
function closeScheduleEditor() {
  const previousId = editingScheduleId;
  if (editingScheduleId && location.hash === "#schedule/" + editingScheduleId) history.replaceState(null, "", "#schedule");
  editingScheduleId = null;
  $("schedule-form").hidden = true;
  $("schedule-editor-home").append($("schedule-form"));
  $("add-schedule").hidden = false;
  $("schedule-form").reset();
  SummaryInstructions.reset();
  ScheduleAutomation.reset();
  scheduleJira.reset();
  renderSchedules();
  const card = [...$("schedules").children].find(node => node.dataset.scheduleId === previousId);
  (card?.querySelector("button") || $("add-schedule")).focus();
}
async function changeSchedule(rule, method, body) {
  if (scheduleBusy) return;
  scheduleBusy = true;
  renderSchedules();
  try {
    await api("/api/schedules/" + encodeURIComponent(rule.id), method, body);
    if (method === "DELETE" && editingScheduleId === rule.id) closeScheduleEditor();
    notice(method === "DELETE" ? "Schedule deleted. Existing recordings are kept." : "Schedule updated.");
  } catch (e) {
    notice(e.message, true);
  } finally {
    scheduleBusy = false;
    await refresh(true);
  }
}
function renderSchedules() {
  if (editingScheduleId && $("schedule-form").parentElement === $("schedules") &&
      !schedules.some(rule => rule.id === editingScheduleId)) {
    closeScheduleEditor();
    notice("Schedule unavailable.", true);
    return;
  }
  const key = JSON.stringify([schedules, scheduleBusy, editingScheduleId]);
  if (key === renderedSchedulesKey) return;
  renderedSchedulesKey = key;
  const children = [];
  if (!schedules.length) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "No recurring meetings yet. Add a meeting and choose the weekdays when the bot should join.";
    children.push(empty);
  }
  for (const rule of schedules) {
    if (rule.id === editingScheduleId) {
      children.push($("schedule-form"));
      continue;
    }
    const card = document.createElement("article");
    card.className = "schedule-card";
    card.dataset.scheduleId = rule.id;
    const title = document.createElement("strong");
    title.textContent = rule.name;
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = rule.enabled ? "Enabled" : "Paused";
    const summary = document.createElement("p");
    summary.textContent = rule.weekdays.map(day => dayNames[day]).join(", ") + " · " + rule.time + " · " + rule.timeZone + " · " + modeNames[rule.recordingMode];
    const next = document.createElement("p");
    next.className = "muted";
    next.textContent = rule.enabled && rule.nextRunAt ? "Next: " + scheduleDate(rule.nextRunAt, rule.timeZone) + " · " + rule.timeZone : "Paused — no automatic launches.";
    const bot = document.createElement("p");
    bot.className = "muted";
    bot.textContent = "Bot: " + (rule.botName ?? "Engineering Assistant");
    const instructions = document.createElement("p");
    instructions.className = "muted";
    const summaryModel = rule.summaryModel?.model || (rule.summaryModel ? "Saved model profile" : "");
    const effort = rule.summaryModel?.effort;
    instructions.textContent = "Summary: " + [summaryModel, effort && effort !== "default" ? "Reasoning: " + effort : "",
      rule.summaryPrompt?.trim() ? "Custom instructions" : "Default instructions"].filter(Boolean).join(" · ");
    const automation = document.createElement("p");
    automation.className = "muted schedule-automation-line";
    automation.textContent = ScheduleAutomation.describe(rule.automation);
    card.append(title, badge, summary, bot, next, instructions, automation);
    if (rule.lastRun) {
      const result = document.createElement("p");
      const statuses = { starting: "Starting", started: "Started", skipped: "Skipped", failed: "Failed to start" };
      result.className = ["skipped", "failed"].includes(rule.lastRun.status) ? "error" : "muted";
      result.textContent = statuses[rule.lastRun.status] + " · " + scheduleDate(rule.lastRun.scheduledAt, rule.timeZone) + (rule.lastRun.reason ? " — " + rule.lastRun.reason : "");
      card.append(result);
    }
    const actions = document.createElement("div");
    actions.className = "actions";
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "secondary";
    edit.textContent = "Edit";
    edit.disabled = scheduleBusy;
    edit.addEventListener("click", () => editSchedule(rule));
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "secondary";
    toggle.textContent = rule.enabled ? "Pause" : "Resume";
    toggle.disabled = scheduleBusy;
    toggle.addEventListener("click", () => void changeSchedule(rule, "PUT", { enabled: !rule.enabled }));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "delete-session";
    remove.textContent = "Delete schedule";
    remove.disabled = scheduleBusy;
    remove.addEventListener("click", () => {
      if (window.confirm("Delete this recurring schedule? Existing recordings will be kept.")) void changeSchedule(rule, "DELETE", {});
    });
    actions.append(edit, toggle, remove);
    card.append(actions);
    children.push(card);
  }
  // Leave the active form attached so polling preserves drafts, focus and selection.
  const list = $("schedules");
  for (const node of [...list.children]) {
    if (!children.includes(node)) node.remove();
  }
  children.forEach((node, index) => {
    if (list.children[index] !== node) list.insertBefore(node, list.children[index] || null);
  });
}
window.addEventListener("automation-catalog-changed", () => {
  $("schedules").querySelectorAll(".schedule-automation-line").forEach((line, index) => {
    line.textContent = ScheduleAutomation.describe(schedules[index].automation);
  });
  renderRecordPresetAutomation();
});
document.querySelector(".summary-settings-link").addEventListener("click", event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  location.hash = event.currentTarget.hash;
  $("tab-settings").focus();
});
$("add-schedule").addEventListener("click", () => editSchedule());
$("cancel-schedule").addEventListener("click", closeScheduleEditor);
$("schedule-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (scheduleBusy) return;
  const weekdays = [...document.querySelectorAll('input[name="weekday"]:checked')].map(input => Number(input.value));
  if (!weekdays.length) { notice("Choose at least one weekday.", true); return; }
  let additional;
  try { additional = scheduleJira.payload(); }
  catch (error) { notice(error.message, true); return; }
  const body = {
    ...additional,
    name: $("schedule-name").value, meetingUrl: $("schedule-url").value,
    ...Projects.assignment($("schedule-project")),
    botName: $("schedule-bot").value,
    weekdays, time: $("schedule-time").value, timeZone: $("schedule-zone").value,
    recordingMode: $("schedule-mode").value,
    summaryPrompt: $("schedule-prompt").value,
    ...SummaryInstructions.payload(),
    ...ScheduleAutomation.payload(),
  };
  const id = editingScheduleId;
  scheduleBusy = true;
  const controls = [...$("schedule-form").elements].filter(control => !$("automation-controls").contains(control));
  for (const control of controls) control.disabled = true;
  ScheduleAutomation.setBusy(true);
  $("add-schedule").disabled = true;
  renderSchedules();
  try {
    await api("/api/schedules" + (id ? "/" + encodeURIComponent(id) : ""), id ? "PUT" : "POST", body);
    closeScheduleEditor();
    notice("Recurring meeting saved.");
  } catch (e) {
    notice(e.message, true);
  } finally {
    scheduleBusy = false;
    const projectSelect = $("schedule-project");
    for (const control of controls) control.disabled = control === projectSelect && !projectSelect.dataset.loaded;
    ScheduleAutomation.setBusy(false);
    $("add-schedule").disabled = false;
    await refresh(true);
  }
});
$("join").addEventListener("submit", async (event) => {
  event.preventDefault();
  busy = true;
  $("start").disabled = true;
  try {
    await api("/api/sessions", "POST", {
      ...Projects.assignment($("record-project")),
      ...(recordPreset && { scheduleId: recordPreset.id, scheduleRevision: recordPreset.revision }),
      meetingUrl: $("meetingUrl").value,
      botName: $("record-bot").value,
      recordingMode: $("record-mode").value,
    });
    $("meetingUrl").value = "";
    $("record-bot").value = $("record-bot").defaultValue;
    $("record-project").value = "";
    $("record-mode").value = "audio";
    clearRecordPreset();
    $("record-dialog").close();
    notice(
      "The bot is starting. Admit it from the waiting room if needed.",
    );
  } catch (e) {
    notice(e.message, true);
    if (e.status === 412 && $("record-dialog").open)
      await loadRecordPresets(Promise.resolve(), recordPresetsRequest.signal);
  } finally {
    busy = false;
    await refresh(true);
  }
});
let deepgramBusy = false;
let deepgramLoading = true;
let deepgramSettings;
function deepgramDraft() {
  const language = $("deepgram-language").value;
  const diarize = $("deepgram-diarize").checked;
  if (deepgramSettings && language && (language !== deepgramSettings.language || diarize !== deepgramSettings.diarize))
    return { language, diarize };
}
function showDeepgramSettings(value) {
  deepgramSettings = value;
  setTranscriptionLanguages($("deepgram-language"), value.languages ?? [], value.language);
  $("deepgram-diarize").checked = value.diarize ?? false;
  deepgramStatus();
}
function deepgramControls() {
  const draft = !!$("deepgram-key").value.trim();
  const preferencesChanged = !!deepgramDraft();
  $("deepgram-key").disabled = deepgramBusy;
  $("deepgram-toggle").disabled = deepgramBusy;
  $("deepgram-language").disabled = deepgramBusy || !deepgramSettings;
  $("deepgram-diarize").disabled = deepgramBusy || !deepgramSettings;
  $("deepgram-save").disabled = deepgramBusy || deepgramLoading || (!draft && !preferencesChanged);
  $("deepgram-save").textContent = preferencesChanged ? "Save settings" : "Save key";
  $("deepgram-check").disabled = deepgramBusy || deepgramLoading || (!draft && !deepgramSettings?.configured);
  $("deepgram-remove").disabled = deepgramBusy || deepgramLoading || !deepgramSettings?.configured;
}
function deepgramMask() {
  $("deepgram-key").type = "password";
  $("deepgram-toggle").textContent = "Show key";
  $("deepgram-toggle").setAttribute("aria-pressed", "false");
}
function deepgramStatus() {
  $("deepgram-status").textContent = deepgramSettings?.configured ? "Key saved. Connection has not been checked." : "No key saved.";
}
$("deepgram-toggle").addEventListener("click", () => {
  const show = $("deepgram-key").type === "password";
  $("deepgram-key").type = show ? "text" : "password";
  $("deepgram-toggle").textContent = show ? "Hide key" : "Show key";
  $("deepgram-toggle").setAttribute("aria-pressed", String(show));
});
$("deepgram-key").addEventListener("input", () => {
  $("deepgram-feedback").textContent = "";
  if (!deepgramLoading) deepgramStatus();
  deepgramControls();
});
for (const id of ["deepgram-language", "deepgram-diarize"]) {
  $(id).addEventListener("change", () => {
    $("deepgram-feedback").textContent = "";
    deepgramControls();
  });
}
async function deepgramAction(action) {
  if (deepgramBusy || deepgramLoading) return;
  const apiKey = $("deepgram-key").value;
  const preferences = deepgramDraft();
  deepgramBusy = true;
  deepgramControls();
  deepgramStatus();
  const feedback = $("deepgram-feedback");
  feedback.className = "muted";
  feedback.textContent = action === "check" ? "Checking connection…" : action === "save" ? "Saving Deepgram settings…" : "Removing key…";
  try {
    const value = await api("/api/settings/deepgram" + (action === "check" ? "/check" : ""),
      action === "check" ? "POST" : action === "save" ? "PUT" : "DELETE",
      action === "remove" ? {} : action === "check" ? { apiKey } :
        { ...(apiKey.trim() && { apiKey }), ...preferences });
    if (action === "check") {
      feedback.className = value.valid ? "muted" : "error";
      feedback.textContent = ($("deepgram-key").value.trim() ? "Entered key: " : "Saved key: ") + value.message;
      if (value.valid && !$("deepgram-key").value.trim()) $("deepgram-status").textContent = "Key saved. Connection verified.";
    } else {
      showDeepgramSettings(value);
      $("deepgram-key").value = "";
      deepgramMask();
      feedback.textContent = action === "remove" ? "API key removed." : preferences ? "Deepgram settings saved." : "API key saved.";
    }
  } catch (error) {
    feedback.className = "error";
    feedback.textContent = error.message;
  } finally {
    deepgramBusy = false;
    deepgramControls();
  }
}
$("deepgram-form").addEventListener("submit", event => { event.preventDefault(); deepgramAction("save"); });
$("deepgram-check").addEventListener("click", () => deepgramAction("check"));
$("deepgram-remove").addEventListener("click", () => deepgramAction("remove"));
api("/api/settings/deepgram").then(showDeepgramSettings).catch(error => {
  $("deepgram-status").textContent = "Key status unavailable.";
  $("deepgram-feedback").className = "error";
  $("deepgram-feedback").textContent = error.message;
}).finally(() => { deepgramLoading = false; deepgramControls(); });
$("stop").addEventListener("click", async () => {
  if (!activeId) return;
  busy = true;
  $("stop").disabled = true;
  try {
    const { warning } = await api("/api/sessions/" + activeId + "/stop", "POST", {});
    notice(warning ? "Stop requested. " + warning : "Saving files and disconnecting the bot…", !!warning);
  } catch (e) {
    notice(e.message, true);
  } finally {
    busy = false;
    await refresh(true);
  }
});
function pollWorkspace() {
  if (!document.hidden) void refresh();
}
pollWorkspace();
setInterval(pollWorkspace, 2000);
document.addEventListener("visibilitychange", pollWorkspace);

$("meeting-search").addEventListener("input", () => {
  meetingsPage = 1;
  render(latestSessions);
});
$("meetings-previous").addEventListener("click", () => {
  meetingsPage = Math.max(1, meetingsPage - 1);
  render(latestSessions);
});
$("meetings-next").addEventListener("click", () => {
  meetingsPage += 1;
  render(latestSessions);
});
let recordPresetsRequest;
function renderRecordPresetAutomation() {
  const preview = $("record-preset-automation");
  preview.hidden = !recordPreset;
  preview.textContent = recordPreset ? ScheduleAutomation.describe(recordPreset.automation) : "";
}
function clearRecordPreset() {
  if (recordPreset) $("record-preset-feedback").hidden = true;
  recordPreset = null;
  $("record-preset-buttons").querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
  renderRecordPresetAutomation();
}
async function loadRecordPresets(projectsReady, signal) {
  const section = $("record-presets");
  const buttons = $("record-preset-buttons");
  const feedback = $("record-preset-feedback");
  section.hidden = feedback.hidden = true;
  buttons.replaceChildren();
  try {
    const [{ schedules: rules }] = await Promise.all([
      api("/api/schedules", "GET", undefined, signal),
      projectsReady,
    ]);
    if (signal.aborted) return;
    const selected = recordPreset && rules.find(rule => rule.id === recordPreset.id && rule.revision === recordPreset.revision);
    if (recordPreset && !selected) {
      feedback.textContent = "The selected schedule changed or was removed. Select it again or edit the Zoom link to clear the selection.";
      feedback.hidden = false;
    }
    for (const rule of rules) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "secondary";
      button.textContent = rule.name;
      button.setAttribute("aria-pressed", String(selected === rule));
      button.addEventListener("click", () => {
        clearRecordPreset();
        recordPreset = rule;
        button.setAttribute("aria-pressed", "true");
        renderRecordPresetAutomation();
        $("meetingUrl").value = rule.meetingUrl;
        const bot = $("record-bot");
        bot.value = rule.botName ?? bot.defaultValue;
        $("record-mode").value = rule.recordingMode;
        const project = $("record-project");
        if (project.dataset.loaded) {
          project.value = rule.projectId || "";
          const missingProject = project.selectedIndex === -1;
          if (missingProject) project.value = "";
          $("record-project-feedback").textContent = missingProject ? "The saved project is unavailable." : "";
        }
      });
      buttons.append(button);
    }
    section.hidden = !rules.length && feedback.hidden;
  } catch {
    if (signal.aborted) return;
    feedback.textContent = "Could not load saved schedules.";
    section.hidden = feedback.hidden = false;
  }
}
$("meetingUrl").addEventListener("input", clearRecordPreset);
$("record-project").addEventListener("change", () => {
  $("record-project-feedback").textContent = "";
});
$("record-meeting").addEventListener("click", () => {
  $("record-notice").textContent = "";
  $("record-notice").hidden = true;
  const project = $("record-project");
  const projectsReady = Projects.fillSelect(project, project.value, $("record-project-feedback"));
  recordPresetsRequest?.abort();
  recordPresetsRequest = new AbortController();
  void loadRecordPresets(projectsReady, recordPresetsRequest.signal);
  void ScheduleAutomation.refresh();
  void loadRecordingCapacity(recordPresetsRequest.signal);
  $("record-dialog").showModal();
  $("meetingUrl").focus();
});
$("close-record").addEventListener("click", () => $("record-dialog").close());
$("record-dialog").addEventListener("close", () => {
  if ($("record-dialog").open) return;
  recordPresetsRequest?.abort();
  $("record-meeting").focus();
});
setInterval(updateTimer, 1000);

void window.PluginUI.init();
Projects.init();
window.MeetingView.init();
