import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Access, Kind, Mention, Observation } from '../../src/infrastructure/storage/issue-insights/contracts';
import { issue } from '../plugins/jira-analytics-fixtures';
import type { archive } from './application';
import { candidate, fact, ok, signal } from './fixture';

const stories: [string, Kind, string[]][] = [
    ['Dashboard filters', 'decision', ['Keep single-value selection for the first release.',
        'An empty selection should include all available values.', 'Should the selected filters be preserved between sessions?']],
    ['Import validation', 'blocker', ['Тестирование ждёт примеров некорректных файлов.',
        'Проверить ошибку на файлах с пустыми строками.', 'The importer now reports malformed rows separately.']],
    ['Activity feed', 'resolution', ['The activity feed loads after restoring the pagination cursor.',
        'Show a placeholder when the activity list is empty.', 'The team will review keyboard navigation next.']],
    ['Release notes and in-product guidance for the new workspace onboarding flow', 'risk',
        ['The release notes depend on the final onboarding copy.', 'The help link may need a temporary destination.',
            'Примеры в справке должны совпадать с первой версией интерфейса.']],
    ['Account handoff', 'dependency', ['The handoff depends on the new permission labels.', 'Send the checklist for review.',
        'The support team confirmed the initial rollout cohort.']],
    ['Export templates', 'requirement_change', ['Retain the original column order in CSV exports.',
        'Dates should use the workspace time zone.', 'Confirm whether exported filenames need a date suffix.']],
    ['Saved preferences', 'progress', ['The browser restores the last selected view.', 'Check whether older profiles migrate correctly.',
        'Keep analytics events for the next release.']],
    ['Search result previews <img src=x onerror=alert(1)>', 'other', ['Превью использует первые две строки описания.',
        'The archived result is still included in the search index.', 'Add a regression case for empty snippets.']],
];
export const issueRows = () => stories.map(([summary], i) => {
    const row = issue(4200 + i);
    return { ...row, key: 'PIM-' + row.id, fields: { ...row.fields, summary } };
});
type Files = ReturnType<typeof archive>;

export async function saveReview(files: Files, api: ReturnType<Files['start']>['api'], access: Access, index: number,
    mode: 'mixed' | 'empty' | 'unlinked') {
    const mid = files.mids[index], file = join(files.dirs[index], 'transcription.json');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const mentions: Mention[] = [], observations: Observation[] = [];
    const segments: { text: string; start: number; end: number }[] = [];
    function add(body: string, kind: Kind, issue: ReturnType<typeof issue> | undefined, unlinked: boolean, timed = true) {
        const source = issue && !unlinked ? issue.key + ' — ' + body : body;
        const segment = segments.length;
        const start = 272 + 7 * segment;
        segments.push({ text: source, start, end: start + 5 });
        const ref = 'm' + segment;
        mentions.push({ ref, spelling: source.slice(0, 100), role: 'discussion',
            locator: { channel: 'transcript', segment, firstChar: 0, endChar: Math.min(100, source.length) },
            resolution: issue && !unlinked ? { link: 'verified', method: 'direct', issueId: issue.id,
                checkedMs: access.checkedMs, verifiedKey: issue.key } : { ...candidate, link: timed ? 'candidate' : 'ambiguous' } });
        observations.push({ ...fact, kind, body, ref, oid: 'finding-' + segment, origin: 'synthetic',
            certainty: kind === 'risk' ? 'possible' : unlinked ? 'unclear' : 'reported',
            evidence: [{ quote: source, segment, firstChar: 0, endChar: source.length,
                startMs: timed ? start * 1000 : null, endMs: timed ? (start + 5) * 1000 : null,
                audioId: timed ? 'audio' : null, audioStartMs: timed ? files.createdMs(index) : null }] });
    }
    if (mode === 'mixed') {
        issueRows().forEach((issue, i) => {
            const [, kind, bodies] = stories[i];
            bodies.forEach((body, j) => add(body, j === 0 ? kind : j === 1 ? 'clarification' : 'open_question', issue, false));
        });
        add('Ask support for a copy of the failed import before triage.', 'action_item', undefined, true);
        add('Нужно уточнить, относится ли эта проверка к текущему релизу.', 'clarification', undefined, true, false);
        add('Check this literal text <img src=x onerror=alert(1)> and ' + 'averylongidentifier'.repeat(12), 'progress', issueRows()[0], false);
        observations[0].evidence.push(observations[1].evidence[0]);
    }
    if (mode === 'unlinked') add('Confirm the rollout date with the support team.', 'action_item', undefined, true, false);
    saved.transcript.segments = segments;
    saved.transcript.text = segments.map(s => s.text).join('\n') || 'No issue decisions were recorded.';
    writeFileSync(file, JSON.stringify(saved));
    const { input, createdMs } = await ok(api.prepare({ mid, access, signal }));
    // Save out of speech order so storage IDs cannot accidentally determine display order.
    return ok(api.saveMeetingResult({ mid, access, signal, input, createdMs, expectedRev: 0, expectedEdit: 0,
        expectedPreviousRun: null, run: randomUUID(), packet: { mentions: mentions.reverse(), observations: observations.reverse() } }));
}
