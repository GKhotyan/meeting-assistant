// Anonymous evaluation cases. Expected labels are human fixtures, never model measurements.
import { buildMeetingContext, contextAlgorithm } from '../../src/plugins/issue-insights/context';
import { transcriptMentions } from '../../src/plugins/jira';

const fact = (kind: string, text: string, match = 'semantic', certainty = 'reported', segments = [0]) =>
    ({ issue: 'i1', kind, text, match, certainty, segments });
export const cases = [
    { name: 'Daily 1', speech: ['По импорту карточек пока не можем закончить тестирование.',
        'Ждём примеры файлов от бизнеса.'], expected: [
        fact('blocker', 'Тестирование импорта приостановлено до получения примеров файлов.', 'semantic', 'reported', [0, 1])] },
    { name: 'Daily 2', speech: ['Для импорта карточек нужны примеры файлов.'], similar: true,
        expected: [fact('dependency', 'Нужны примеры файлов.', 'ambiguous')] },
    { name: 'Daily 3', speech: ['Вчера занимался, сегодня продолжу.'], expected: [] },
    { name: 'Daily 4', speech: ['Блокеров нет, тестирование продолжается.'], expected: [] },
    { name: 'Daily 5', speech: ['По импорту карточек товаров. Возможно, нам понадобится доработка API.'],
        expected: [fact('risk', 'Для импорта может потребоваться доработка API.', 'semantic', 'possible')] },
    { name: 'Grooming 1', screen: true, speech: ['При импорте карточек проверяем уникальность артикула.'],
        expected: [fact('clarification', 'При импорте проверяется уникальность артикула.', 'screen')] },
    { name: 'Grooming 2', screen: true, speech: ['По PIM-1256 закончили валидацию справочников.'],
        expected: [fact('progress', 'Валидация справочников завершена.', 'explicit')] },
    { name: 'Grooming 3', screen: true, speech: ['Слышно меня?'], expected: [] },
    { name: 'Grooming 4', screen: true, speech: ['Для импорта карточек решили принимать XML.',
        'Отменяем XML. Согласовали только CSV.'], expected: [
        fact('decision', 'Вместо XML согласован импорт только CSV.', 'screen', 'reported', [0, 1])] },
    { name: 'Delivery', speech: ['Product card import testing is blocked until sample files arrive.'],
        expected: [fact('blocker', 'Import testing is waiting for sample files.')] },
];

export function scenario({ speech, screen, similar, name }: typeof cases[number]) {
    const titles = name === 'Delivery' ? ['Product card import', 'Dictionary validation'] :
        ['Импорт карточек товаров', similar ? 'Импорт карточек товаров' : 'Валидация справочников'];
    const issues = titles.map((summary, n) => ({
        summary, id: String(8000 + n), key: n ? 'PIM-1256' : 'PIM-1234', type: 'Task',
        description: summary + (similar ? ' из файла' : ''), statusId: '101', status: 'In progress',
    }));
    return buildMeetingContext({
        meetingId: 'synthetic', createdMs: 1, projectKey: 'PIM',
        versions: { algorithm: contextAlgorithm, transcript: 'v', sources: 's', analytics: 'a', fingerprint: 'f' },
    }, {
        text: speech.join(' '), audioStartMs: 100, audioId: 'a',
        segments: speech.map((text, i) => ({ text, startMs: 1000 * i, endMs: 1000 * (i + 1) })),
        frames: screen ? [1, 2].map(n => ({ issueKey: 'PIM-1234', frameRef: String(n), sourceVersion: 'v',
            capturedAtMs: 100, endCaptureMs: 2100 })) : [],
        additional: { origin: 'manual', mode: 'jql', receivedAt: '2026-01-01', sourceVersion: 'x', coverage: 'Completed', issues },
    }, transcriptMentions, new Map());
}
