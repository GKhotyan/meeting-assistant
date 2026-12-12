const LLMStatistic = (() => {
  const element = id => document.getElementById(id);
  const refreshButton = element("llm-statistic-refresh");
  const status = element("llm-statistic-status");
  const results = element("llm-statistic-results");
  const rows = element("llm-statistic-models");
  const format = new Intl.NumberFormat(document.documentElement.lang);

  function modelRow(model) {
    const row = document.createElement("tr");
    const identity = document.createElement("th");
    identity.scope = "row";
    identity.textContent = model.name;
    const modelName = document.createElement("small");
    modelName.className = "muted";
    modelName.textContent = model.model;
    identity.append(modelName);
    if (model.incompleteUsage) {
      const note = document.createElement("small");
      note.className = "muted";
      note.textContent = `${format.format(model.incompleteUsage)} with incomplete usage`;
      identity.append(note);
    }
    row.append(identity);
    for (const tokens of [model.inputTokens, model.outputTokens, model.inputTokens + model.outputTokens])
      row.insertCell().textContent = format.format(tokens);
    return row;
  }

  async function refresh() {
    if (refreshButton.disabled) return;
    refreshButton.disabled = true;
    results.hidden = true;
    status.textContent = "Loading LLM token usage…";
    try {
      const response = await fetch("/api/settings/llm-statistic");
      if (!response.ok) throw new Error();
      const { models, trackingInterrupted } = await response.json();
      const totals = models.reduce((sum, model) => ({
        input: sum.input + model.inputTokens,
        output: sum.output + model.outputTokens,
        incomplete: sum.incomplete + model.incompleteUsage,
      }), { input: 0, output: 0, incomplete: 0 });
      rows.replaceChildren(...models.map(modelRow));
      element("llm-input-tokens").textContent = format.format(totals.input);
      element("llm-output-tokens").textContent = format.format(totals.output);
      element("llm-total-tokens").textContent = format.format(totals.input + totals.output);
      const notes = [];
      if (!models.length) notes.push("No LLM usage recorded yet.");
      if (totals.incomplete) {
        const responses = totals.incomplete === 1 ? "response" : "responses";
        notes.push(`${format.format(totals.incomplete)} ${responses} reported incomplete token usage.`);
      }
      if (trackingInterrupted) notes.push("Some responses could not be saved to the usage history.");
      status.textContent = notes.join(" ");
      results.hidden = !models.length;
    } catch {
      status.textContent = "Could not load LLM token usage. Try refreshing.";
    } finally {
      refreshButton.disabled = false;
    }
  }

  refreshButton.addEventListener("click", refresh);
  return { refresh };
})();
