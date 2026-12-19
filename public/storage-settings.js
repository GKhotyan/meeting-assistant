(() => {
  const get = id => document.getElementById(id);
  const manual = get("storage-manual");
  const automatic = get("storage-automatic");
  const dialog = get("storage-preview");
  const confirm = get("storage-preview-confirm");
  const cancel = get("storage-preview-cancel");
  const policy = get("storage-policy");
  const autoRule = get("storage-auto-rule");
  const enabled = automatic.elements.namedItem("enabled");
  const base = "/api/settings/storage";
  let onConfirm;
  let loaded = false;
  let loading = false;
  let busy = false;
  let savedRule;

  function formatDate(value) {
    return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  }

  function space(bytes) {
    const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
    if (bytes >= 1024 ** 3) return format.format(bytes / 1024 ** 3) + " GiB";
    if (bytes >= 1024 ** 2) return format.format(bytes / 1024 ** 2) + " MiB";
    return bytes >= 1024 ? format.format(bytes / 1024) + " KiB" : bytes + " B";
  }

  function count(total, unit) {
    return total + " " + unit + (total === 1 ? "" : "s");
  }

  function readRule(form) {
    return {
      days: form.elements.namedItem("days").valueAsNumber,
      types: [...form.querySelectorAll('[name="types"]:checked')].map(input => input.value),
      protectAudio: form.elements.namedItem("protectAudio").checked,
    };
  }

  function updateSchedule(state) {
    let text = state.enabled ? "Next cleanup " + formatDate(state.nextRunAt) + "." : "Automatic cleanup is off.";
    if (state.lastRun) text += " Last run " + formatDate(state.lastRun.at) + ". " + outcome(state.lastRun);
    get("storage-schedule").textContent = text;
  }

  async function load() {
    if (loaded || loading) return;
    loading = true;
    try {
      const state = await api(base);
      savedRule = state;
      enabled.checked = state.enabled;
      automatic.elements.namedItem("days").value = state.days;
      automatic.elements.namedItem("protectAudio").checked = state.protectAudio;
      for (const input of automatic.querySelectorAll('[name="types"]')) input.checked = state.types.includes(input.value);
      autoRule.disabled = !state.enabled;
      policy.disabled = false;
      updateSchedule(state);
      get("storage-automatic-feedback").textContent = "";
      loaded = true;
    } catch (error) {
      get("storage-automatic-feedback").textContent = error.message;
    } finally {
      loading = false;
    }
  }

  window.addEventListener("hashchange", () => {
    if (location.hash === "#settings/storage") void load();
    else {
      loaded = false;
      policy.disabled = true;
    }
  });
  if (location.hash === "#settings/storage") void load();

  enabled.addEventListener("change", () => { autoRule.disabled = !enabled.checked; });

  function showPreview(preview, scheduled, action, recovery = false) {
    if (dialog.open) return;
    get("storage-preview-title").textContent = recovery ? "Review recovery chunks" : scheduled ? "Review automatic cleanup" : "Review files to delete";
    get("storage-preview-total").textContent = preview.files
      ? count(preview.files, "file") + " in " + count(preview.meetings.length, "meeting") + " · " +
        space(preview.bytes) + (recovery ? " potentially freed" : " · retention started before " + formatDate(preview.cutoff))
      : recovery ? "No recovery chunks qualify for cleanup." : "No files match this rule today.";
    const skipped = [];
    if (preview.protectedAudio) skipped.push(count(preview.protectedAudio, "audio file") + " kept because no usable transcript is available");
    if (preview.protectedFinalAudio) skipped.push(count(preview.protectedFinalAudio, "final audio file") + " kept after recovery cleanup");
    if (preview.busyMeetings) skipped.push(count(preview.busyMeetings, "meeting") + " in use");
    get("storage-preview-skips").textContent = skipped.join(" · ");
    const review = get("storage-review");
    review.hidden = !preview.manualReview?.length;
    review.textContent = review.hidden ? "" : "Kept for manual review because the interruption time is unknown — " +
      preview.manualReview.map(meeting => meeting.name + " (" + meeting.id + ")").join(", ");
    const list = get("storage-preview-list");
    list.replaceChildren(...preview.meetings.map(meeting => {
      const item = document.createElement("li");
      if (recovery) {
        item.textContent = meeting.name + " · " + count(meeting.files, "chunk") + " · " + space(meeting.bytes);
        return item;
      }
      const types = Object.entries({ audio: "audio file", screen: "video", screenshot: "screenshot" })
        .filter(([type]) => meeting.counts[type])
        .map(([type, label]) => count(meeting.counts[type], label));
      const date = meeting.interruptionDetectedAt
        ? "Interruption detected " + formatDate(meeting.interruptionDetectedAt) : formatDate(meeting.endedAt);
      item.textContent = meeting.name + " · " + date + " · " + types.join(", ") + " · " + space(meeting.bytes);
      return item;
    }));
    list.hidden = !preview.files;
    get("storage-preview-help").textContent = recovery
      ? "Delete the listed chunks after verifying the saved audio. The saved audio will be kept by media cleanup."
      : scheduled
      ? "The daily rule applies to future matches too. If you enable or change the rule, the first run is in about 24 hours."
      : "This permanently deletes the listed recording media. The meeting and its saved results remain.";
    get("storage-preview-error").textContent = "";
    confirm.textContent = scheduled ? "Save automatic cleanup" : "Delete " + count(preview.files, "file");
    confirm.classList.toggle("stop-button", !scheduled);
    confirm.hidden = !scheduled && !preview.files;
    cancel.textContent = confirm.hidden ? "Close" : "Cancel";
    onConfirm = action;
    dialog.showModal();
  }

  function outcome(result) {
    if (result.error) return result.error;
    const parts = [count(result.deletedFiles, "file") + " deleted", space(result.freedBytes) + " freed"];
    if (result.skippedFiles) parts.push(count(result.skippedFiles, "file") + " skipped");
    if (result.protectedFinalAudio) parts.push(count(result.protectedFinalAudio, "final audio file") + " kept after recovery cleanup");
    if (result.protectedAudio) parts.push(count(result.protectedAudio, "audio file") + " protected");
    if (result.busyMeetings) parts.push(count(result.busyMeetings, "meeting") + " in use");
    if (result.manualReviewCount) parts.push(count(result.manualReviewCount, "meeting") + " kept for manual review. Open Preview cleanup for details");
    if (result.errors) parts.push(count(result.errors, "error"));
    return parts.join(" · ") + ".";
  }

  async function preview(form, scheduled, action) {
    const feedback = get(scheduled ? "storage-automatic-feedback" : "storage-manual-feedback");
    const rule = readRule(form);
    if (!rule.types.length) {
      feedback.textContent = "Select at least one media type.";
      return;
    }
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    feedback.textContent = "Checking recording files…";
    try {
      const result = await api(base + "/preview", "POST", rule);
      feedback.textContent = "";
      if (location.hash === "#settings/storage") showPreview(result, scheduled, () => action(rule, result));
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  }

  manual.addEventListener("submit", event => {
    event.preventDefault();
    void preview(manual, false, async (_rule, result) => {
      const deleted = await api(base + "/cleanup", "POST", { token: result.token });
      get("storage-manual-feedback").textContent = outcome(deleted);
    });
  });

  const measure = get("storage-usage-refresh");
  measure.addEventListener("click", async () => {
    const feedback = get("storage-usage-feedback");
    const values = get("storage-usage-values");
    measure.disabled = true;
    feedback.textContent = "Measuring storage…";
    try {
      const usage = await api(base + "/usage");
      const rows = usage.volumes.flatMap(volume => [
        [volume.name + " filesystem capacity", volume.totalBytes],
        [volume.name + " free space", volume.availableBytes],
      ]);
      for (const [label, key] of [
        ["Final audio", "finalAudioBytes"], ["Recovery chunks", "recoveryChunkBytes"],
        ["Video", "screenBytes"], ["Screenshots", "screenshotBytes"], ["Transcripts", "transcriptBytes"],
        ["Summaries", "summaryBytes"], ["Plugin results", "pluginResultBytes"], ["Temporary files", "temporaryBytes"],
      ]) rows.push([label, usage[key]]);
      values.replaceChildren(...rows.flatMap(([label, bytes]) => {
        const name = document.createElement("dt");
        const value = document.createElement("dd");
        name.textContent = label;
        value.textContent = Number.isFinite(bytes) ? space(bytes) : "Unavailable";
        return [name, value];
      }));
      values.hidden = false;
      measure.textContent = "Refresh disk usage";
      feedback.textContent = "Measured " + formatDate(Date.now()) + ".";
    } catch (error) {
      feedback.textContent = error.message;
    } finally { measure.disabled = false; }
  });

  const recoveryPreview = get("storage-recovery-preview");
  recoveryPreview.addEventListener("click", async () => {
    const feedback = get("storage-recovery-feedback");
    recoveryPreview.disabled = true;
    feedback.textContent = "Checking recovery chunks…";
    try {
      const preview = await api(base + "/recovery/preview", "POST", {});
      feedback.textContent = "";
      if (location.hash === "#settings/storage") showPreview(preview, false, async () => {
        const result = await api(base + "/recovery/cleanup", "POST", { token: preview.token });
        feedback.textContent = outcome(result);
      }, true);
    } catch (error) {
      feedback.textContent = error.message;
    } finally { recoveryPreview.disabled = false; }
  });

  async function save(rule, active) {
    const result = await api(base, "PUT", { ...rule, enabled: active });
    savedRule = result;
    updateSchedule(result);
    get("storage-automatic-feedback").textContent = "Settings saved.";
  }

  automatic.addEventListener("submit", async event => {
    event.preventDefault();
    if (enabled.checked) {
      await preview(automatic, true, rule => save(rule, true));
    } else {
      const submit = automatic.querySelector('button[type="submit"]');
      submit.disabled = true;
      try { await save(savedRule, false); }
      catch (error) { get("storage-automatic-feedback").textContent = error.message; }
      finally { submit.disabled = false; }
    }
  });

  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  confirm.addEventListener("click", async () => {
    if (busy) return;
    busy = confirm.disabled = cancel.disabled = true;
    get("storage-preview-error").textContent = "";
    const label = confirm.textContent;
    confirm.textContent = "Working…";
    try {
      await onConfirm();
      dialog.close();
    } catch (error) {
      get("storage-preview-error").textContent = error.message;
    } finally {
      confirm.textContent = label;
      busy = confirm.disabled = cancel.disabled = false;
    }
  });
})();
