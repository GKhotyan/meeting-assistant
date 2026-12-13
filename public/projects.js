const Projects = (() => {
  let project = null;
  let currentPage = 1;
  let routeGeneration = 0;
  let historyKey = "";
  let updatingHistory = false;
  let meetingKey = null;
  let savingMeeting = null;
  let jiraAbort = null;
  const tabs = ["meetings", "overview", "jira"];
  const limit = 10;
  const projectRoute = /^#project\/([a-zA-Z0-9-]+)(?:\/page\/([1-9][0-9]*)|\/(overview|jira))?$/;
  const meetingSuffix = () => location.hash.includes("?from=") ? location.hash.slice(location.hash.indexOf("?from=")) : "";
  const pageHash = (id, page) => "#project/" + id + (page > 1 ? "/page/" + page : "");
  const link = (name, href) => {
    const a = document.createElement("a");
    a.textContent = name;
    a.href = href;
    return a;
  };
  function projectCard(project) {
    const card = document.createElement("a");
    card.className = "project-card";
    card.href = pageHash(project.id, 1);
    const icon = document.createElement("span");
    icon.className = "project-card-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "▱";
    const name = document.createElement("span");
    name.textContent = project.name;
    card.append(icon, name);
    return card;
  }
  function options(select, projects, id) {
    select.replaceChildren(new Option("No project", ""), ...projects.map(p => new Option(p.name, p.id)));
    select.value = id || "";
    select.disabled = false;
    select.dataset.loaded = "true";
  }
  async function fillSelect(select, id, feedback) {
    const request = String(Number(select.dataset.request || 0) + 1);
    select.dataset.request = request;
    select.disabled = true;
    delete select.dataset.loaded;
    feedback.textContent = "";
    try {
      const { projects } = await api("/api/projects");
      if (select.dataset.request === request) options(select, projects, id);
    } catch (error) {
      if (select.dataset.request !== request) return;
      select.replaceChildren(new Option("Projects unavailable", ""));
      feedback.textContent = error.message;
    }
  }
  function assignment(select) {
    return select.dataset.loaded ? { projectId: select.value || null } : {};
  }
  function resetMeeting() {
    meetingKey = null;
    $("meeting-project-area").hidden = true;
    $("meeting-project-feedback").textContent = "";
  }
  function meeting(session) {
    const key = JSON.stringify([session.id, session.projectId, session.projectFromSchedule]);
    if (key === meetingKey || savingMeeting === session.id) return;
    meetingKey = key;
    $("meeting-project-area").hidden = false;
    $("meeting-project-label").hidden = !!session.projectFromSchedule;
    $("meeting-project-inherited").hidden = !session.projectFromSchedule;
    const select = $("meeting-project");
    select.dataset.meetingId = session.id;
    if (!session.projectFromSchedule) {
      void fillSelect(select, session.projectId, $("meeting-project-catalog-feedback"));
      return;
    }
    $("meeting-edit-schedule").href = "#schedule/" + session.scheduleId;
    $("meeting-project-value").textContent = session.projectId ? "Loading…" : "No project";
    if (session.projectId) {
      api("/api/projects").then(({ projects }) => {
        if (meetingKey !== key) return;
        const p = projects.find(item => item.id === session.projectId);
        if (p) $("meeting-project-value").replaceChildren(link(p.name, pageHash(p.id, 1)));
      }).catch(error => { if (meetingKey === key) $("meeting-project-value").textContent = error.message; });
    }
  }
  function editor(rename) {
    $("project-form").hidden = !!project && !rename;
    $("project-name").value = rename ? project.name : "";
    $("project-submit").textContent = rename ? "Save name" : "Create project";
    $("project-cancel").hidden = !rename;
    if (rename) $("project-name").focus();
  }
  function historyRows(sessions) {
    return sessions.map(s => {
      const row = document.createElement("div");
      row.className = "project-row";
      const date = document.createElement("time");
      date.dateTime = s.createdAt;
      date.textContent = new Date(s.createdAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
      row.append(date, link(s.meetingName || "Meeting", "#meeting/" + s.id + "/recording?from=" + location.hash.slice(1)));
      return row;
    });
  }
  function closeJira() {
    jiraAbort?.abort();
    jiraAbort = null;
    $("project-jira").replaceChildren();
    $("project-jira").hidden = true;
  }
  async function openJira(projectId) {
    jiraAbort = new AbortController();
    const { signal } = jiraAbort;
    const element = $("project-jira");
    element.textContent = "Loading Jira…";
    try {
      const { mountProject } = await import("/plugins/jira.js");
      if (!signal.aborted) await mountProject({ element, projectId, api, signal });
    } catch (error) {
      if (!signal.aborted) element.textContent = error.message;
    }
  }
  async function routeWorkspace() {
    closeJira();
    const generation = ++routeGeneration;
    const hash = location.hash;
    const match = projectRoute.exec(hash);
    const edit = /^#schedule\/([a-zA-Z0-9-]+)$/.exec(hash);
    const settings = /^#settings(?:\/([a-z][a-z0-9-]*))?$/.exec(hash);
    const current = () => generation === routeGeneration && location.hash === hash;
    try {
      if (hash !== "#projects" && !match) {
        if (settings) openSettings(settings[1]);
        else switchTab(edit || hash === "#schedule" ? "schedule" : "now");
        if (edit) {
          const { schedules } = await api("/api/schedules");
          if (!current()) return;
          const rule = schedules.find(s => s.id === edit[1]);
          if (rule) editSchedule(rule);
          else { closeScheduleEditor(); notice("Schedule unavailable.", true); }
        }
        return;
      }
      switchTab("projects");
      $("project-tabs").hidden = !match || project?.id !== match[1];
      $("project-meetings").hidden = true;
      $("project-overview").hidden = true;
      project = null;
      historyKey = "";
      $("project-heading").hidden = true;
      $("projects").replaceChildren();
      $("project-history").replaceChildren();
      $("project-status").textContent = "";
      $("project-pagination").hidden = true;
      editor(false);
      if (!match) {
        const { projects } = await api("/api/projects");
        if (!current()) return;
        $("projects").replaceChildren(...projects.map(projectCard));
        if (!projects.length) $("project-status").textContent = "No projects yet.";
        return;
      }
      $("project-form").hidden = true;
      currentPage = Number(match[2] || 1);
      await loadProject(match[1], current, match[3]);
    } catch (error) {
      if (!current()) return;
      if (hash === "#projects" || match) {
        $("project-form").hidden = true;
        $("project-status").textContent = error.message;
      } else notice(error.message, true);
    }
  }
  async function loadProject(id, current, view = "meetings") {
    const result = await api("/api/projects/" + id + "?page=" + currentPage + "&limit=" + limit);
    if (!current()) return;
    if (view === "jira" && !PluginUI.isReady()) return;
    const jiraActive = PluginUI.isActive("jira");
    if (view === "jira" && !jiraActive) { location.replace(pageHash(id, 1)); return; }
    project = result.project;
    const pages = Math.max(1, Math.ceil(result.total / limit));
    if (currentPage > pages) { location.replace(pageHash(project.id, pages)); return; }
    $("page-title").textContent = project.name;
    $("project-heading").hidden = false;
    $("project-tabs").hidden = false;
    $("project-tab-jira").hidden = !jiraActive;
    for (const name of tabs) {
      const active = name === view;
      const tab = $("project-tab-" + name);
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      $("project-" + name).hidden = !active;
    }
    if (view === "jira") {
      void openJira(id);
      return;
    }
    if (view === "overview") {
      ProjectOverview.open(project.id);
      return;
    }
    const key = JSON.stringify([currentPage, result.sessions, result.total]);
    if (key === historyKey) return;
    historyKey = key;
    $("project-history").replaceChildren(...historyRows(result.sessions));
    $("project-status").textContent = result.total ? "" : "No meetings in this project yet.";
    $("project-pagination").hidden = pages <= 1;
    $("project-previous").disabled = currentPage === 1;
    $("project-next").disabled = currentPage >= pages;
    $("project-page").textContent = "Page " + currentPage + " of " + pages;
  }
  async function refreshHistory() {
    const hash = location.hash;
    if (document.hidden || !project || $("project-meetings").hidden || !projectRoute.test(hash) || updatingHistory) return;
    const generation = routeGeneration;
    updatingHistory = true;
    try {
      await loadProject(project.id, () => hash === location.hash && generation === routeGeneration);
    } catch (error) {
      if (hash === location.hash) notice(error.message, true);
    } finally { updatingHistory = false; }
  }
  function init() {
    ProjectOverview.init();
    window.addEventListener("hashchange", closeJira);
    window.addEventListener("plugins-changed", () => {
      const active = PluginUI.isActive("jira");
      $("project-tab-jira").hidden = !active;
      const match = projectRoute.exec(location.hash);
      if (match?.[3] !== "jira") return;
      if (!active && PluginUI.isReady()) {
        closeJira();
        location.replace(pageHash(match[1], 1));
      } else if (active && !jiraAbort) {
        void routeWorkspace();
      }
    });
    for (const name of tabs) {
      const tab = $("project-tab-" + name);
      tab.onclick = () => {
        if (project && tab.getAttribute("aria-selected") !== "true")
          location.hash = pageHash(project.id, 1) + (name === "meetings" ? "" : "/" + name);
      };
      tab.onkeydown = event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const visible = tabs.filter(item => !$("project-tab-" + item).hidden);
        const direction = event.key === "ArrowLeft" ? -1 : 1;
        const target = event.key === "Home" ? visible[0] : event.key === "End" ? visible.at(-1) :
          visible[(visible.indexOf(name) + direction + visible.length) % visible.length];
        $("project-tab-" + target).focus();
        $("project-tab-" + target).click();
      };
    }
    setInterval(refreshHistory, 5000);
    $("project-rename").onclick = () => editor(true);
    $("project-cancel").onclick = () => editor(false);
    $("project-previous").onclick = () => { location.hash = pageHash(project.id, currentPage - 1); };
    $("project-next").onclick = () => { location.hash = pageHash(project.id, currentPage + 1); };
    $("project-form").onsubmit = async event => {
      event.preventDefault();
      const submit = $("project-submit");
      if (submit.disabled) return;
      const hash = location.hash;
      submit.disabled = true;
      try {
        const renamed = !!project;
        const p = await api("/api/projects" + (renamed ? "/" + project.id : ""), renamed ? "PUT" : "POST", { name: $("project-name").value });
        if (hash !== location.hash) return;
        if (renamed) await routeWorkspace();
        else {
          $("projects").append(projectCard(p));
          $("project-status").textContent = "";
          editor(false);
        }
      } catch (error) { if (hash === location.hash) $("project-status").textContent = error.message; }
      finally { submit.disabled = false; }
    };
    $("meeting-project").onchange = async event => {
      const select = event.target;
      const id = select.dataset.meetingId;
      savingMeeting = id;
      select.disabled = true;
      try {
        await api("/api/sessions/" + id + "/project", "PUT", assignment(select));
        if (id === select.dataset.meetingId) $("meeting-project-feedback").textContent = "Project saved.";
      } catch (error) {
        if (id === select.dataset.meetingId) $("meeting-project-feedback").textContent = error.message;
      } finally {
        if (savingMeeting === id) savingMeeting = null;
        meetingKey = null;
        await MeetingView.refresh();
      }
    };
  }
  return { init, meeting, resetMeeting, routeWorkspace, fillSelect, assignment, meetingSuffix };
})();
