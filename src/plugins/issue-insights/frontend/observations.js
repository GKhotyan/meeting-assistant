const labels = {
  blocker: 'Blocker', resolution: 'Resolution', dependency: 'Dependency', risk: 'Risk', decision: 'Decision',
  requirement_change: 'Requirement change', clarification: 'Clarification', progress: 'Progress',
  open_question: 'Open question', action_item: 'Action item', other: 'Other',
};
const certaintyLabels = { possible: 'Possible', unclear: 'Unclear' };

function node(tag, text = '', className = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}

function timecode(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60) % 60;
  const hours = Math.floor(seconds / 3600);
  const pad = n => String(n).padStart(2, '0');
  return (hours ? hours + ':' : '') + pad(minutes) + ':' + pad(seconds % 60);
}

function observation({ kind, body, certainty, atMs, evidence }) {
  const row = node('li', '', 'insights-observation');
  const meta = node('div', '', 'insights-observation-meta');
  const type = node('strong', labels[kind], 'insights-observation-type');
  type.dataset.kind = kind;
  meta.append(type);
  if (certaintyLabels[certainty]) meta.append(node('span', certaintyLabels[certainty], 'muted'));
  if (atMs !== null) meta.append(node('span', timecode(atMs), 'muted insights-timecode'));
  row.append(meta, node('p', body, 'insights-observation-text'));

  const sources = node('details', '', 'insights-evidence');
  sources.append(node('summary', evidence.length === 1 ? 'Source quote' : 'Source quotes (' + evidence.length + ')'));
  for (const source of evidence) {
    const quote = node('blockquote');
    quote.append(node('div', source.atMs === null ? 'Source' : 'Source · ' + timecode(source.atMs), 'muted insights-timecode'),
      node('p', source.quote));
    sources.append(quote);
  }
  row.append(sources);
  return row;
}

export function renderObservations(container, { limited, groups }) {
  const heading = node('div', '', 'insights-view-heading');
  heading.append(node('h4', 'Saved observations'));
  const sections = groups.map(({ issue, observations }, index) => {
    const group = node('details', '', 'insights-group');
    group.open = groups.length <= 4 || index < 2;
    const summary = node('summary');
    const title = node('span', '', 'insights-group-title');
    title.append(node('strong', issue?.key ?? 'Unlinked observations'));
    if (issue?.title) title.append(node('span', issue.title));
    const label = node('span', '', 'insights-group-label');
    label.append(title, node('span', observations.length + (observations.length === 1 ? ' observation' : ' observations'),
      'muted insights-group-count'));
    summary.append(label);
    group.append(summary);
    if (!issue) group.append(node('p', 'These observations could not be confidently linked to a specific Jira issue.', 'muted insights-group-note'));
    if (issue?.url) {
      const link = node('a', 'Open ' + issue.key + ' in Jira', 'insights-jira-link');
      link.href = issue.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      group.append(link);
    }
    const list = node('ul');
    list.append(...observations.map(observation));
    group.append(list);
    return group;
  });
  if (sections.length > 1) {
    const actions = node('div', '', 'insights-group-actions');
    for (const open of [true, false]) {
      const button = node('button', open ? 'Expand all' : 'Collapse all', 'secondary');
      button.type = 'button';
      button.onclick = () => { for (const group of sections) group.open = open; };
      actions.append(button);
    }
    heading.append(actions);
  }
  container.replaceChildren(heading);
  if (limited) {
    const notice = groups.length ? 'Some saved observations are hidden.' :
      'Observations were saved, but none can be shown yet.';
    container.append(node('p', notice + ' The related issues may be missing from Jira Analytics, access may be restricted, or links may need review. Check Jira Analytics, then select Refresh here.', 'muted'));
  } else if (!groups.length) container.append(node('p', 'No issue insights were found in this meeting.', 'muted'));
  container.append(...sections);
}

export function observationStats({ groups }) {
  const observations = groups.flatMap(group => group.observations);
  return {
    observations: observations.length,
    issues: groups.filter(group => group.issue).length,
    unlinked: groups.find(group => !group.issue)?.observations.length ?? 0,
    blockers: observations.filter(o => o.kind === 'blocker').length,
    decisions: observations.filter(o => o.kind === 'decision').length,
    risks: observations.filter(o => o.kind === 'risk').length,
  };
}
