import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ScopedStore } from '../../src/infrastructure/storage/scoped-store';
import { scenarioStorageKey } from '../../src/plugins/ai-screen-analysis/scenario';
import { archive } from './application';

// Each marked span has an independently assigned expected key. Six turns per minute.
const updates = [
    '👋 Начнём с импорта. По [PIM-1234|PIM-1234] вчера нашли ошибку в проверке пустых полей.',
    'В [PIM-4059|задаче 40 59] осталась проверка обмена ценами. Поставщик пока не прислал пример.',
    'Уточню про [PIM-1234|pim - 1234]. Вчерашняя выгрузка содержит 4059 записей, из них 17 без названия.',
    'Справочник цветов в [PIM-301|PIM 301] уже обновили. В [PIM-302|PIM-302] меняем сортировку размеров.',
    'Ключ [CAT-72|CAT-72] относится к соседней команде. Договорились дождаться их документации.',
    'Есть [PIM-987|баг №987] в фильтре доступности. На втором складе в наличии всего 42 штуки.',
    'Про [PIM-4059|пи ай эм 4059] пришло письмо. Файл передадут после 12:30, дождёмся его сегодня.',
    'Проверили карточки на версии 12.30. Неверные примеры PIM-0 и PIM-12abc не прошли валидацию.',
    'По [PIM-301|PIM-301] вопросов нет. Повторю, [PIM-301|PIM-301] можно переводить в проверку.',
    'В [PIM-451|тикете номер 451] обсуждаем шаблон для категории обуви. Нужен комментарий редакторов.',
    'Вернусь к [PIM-1234|PIM-1234]. Проверили исправление на том же файле, пустые поля обработаны.',
    'По выгрузке на витрину есть [PIM-78|ticket #78]. Там отложили изменение структуры до пятницы.',
    'На стенде снова видим расхождение. [PIM-987|Задача 987] вернулась в разработку после проверки.',
    'Сроки остались прежними, тестирование 10.12.2026 в 14:30. В отчёте будет 120 строк.',
    'По [PIM-555|PIM-555] добавили журнал изменений. Для [PIM-556|PIM-556] договорились оставить прежний формат.',
    'Уточнение по [PIM-451|PIM-451]. Дизайнер отправил макет и ждёт список обязательных характеристик.',
    'Давайте закроем [PIM-4059|PIM-4059] после сверки. У [CAT-72|CAT-72] пока нет даты выхода.',
    'Последний вопрос по [PIM-1234|PIM-1234]. Если тесты пройдут, включим исправление в вечернюю сборку.',
];
const dialogue = [
    ['Что именно изменилось со вчерашнего дня и кто уже успел посмотреть результат проверки на стенде?',
        'Сравнили с прошлой поставкой. Новых ошибок в обязательных полях после повторного запуска не нашли.',
        'Пришлите тогда в общий чат ссылку на протокол, я сверю итоговые числа со своей выборкой.',
        'Хорошо, я приложу и исходные строки. Часть значений пришлось заполнить вручную для проверки.',
        'Понял, спасибо. Давайте теперь обсудим следующий пункт и вернёмся к остальным деталям после встречи.'],
    ['Можно ли продолжить проверку на локальной копии, пока мы ждём ответа от коллег со стороны каталога?',
        'Да, часть примеров уже подготовили. Для остальных придётся запросить свежие данные у владельцев раздела.',
        'Тогда заберу это на себя. По результатам отпишусь в общем канале и добавлю примеры запросов.',
        'Обратите внимание на товары с несколькими вариантами упаковки. В прошлый раз там не хватало данных.',
        'Договорились, это отдельно проверим. Переходим к следующему вопросу, осталось немного времени до планирования.'],
];

export function daily(minutes = 18) {
    const expected: { key: string; spelling: string; firstChar: number; endChar: number;
        segment: number; local: number; startMs: number; endMs: number }[] = [];
    const segments: { text: string; speaker: number; start: number; end: number }[] = [];
    let text = '';
    for (let minute = 0; minute < minutes; minute++) {
        const lines = [updates[minute % updates.length], ...dialogue[minute % dialogue.length]];
        for (const [turn, line] of lines.entries()) {
            const segment = segments.length, start = segment * 10, end = start + (segment === minutes * 6 - 1 ? 10 : 8);
            if (segment) text += ' ';
            let value = '', cursor = 0;
            for (const marker of line.matchAll(/\[([^|]+)\|([^\]]+)\]/gu)) {
                const [, key, spelling] = marker;
                value += line.slice(cursor, marker.index);
                const firstChar = text.length + value.length;
                expected.push({ key, spelling, firstChar, endChar: firstChar + spelling.length,
                    segment, local: value.length, startMs: start * 1000, endMs: end * 1000 });
                value += spelling;
                cursor = marker.index + marker[0].length;
            }
            value += line.slice(cursor);
            segments.push({ text: value, speaker: (minute + turn) % 4, start, end });
            text += value;
        }
    }
    return { text, segments, expected };
}

export function dailyArchive(root: string, minutes = 18) {
    const files = archive(root, 1);
    const mid = files.mids[0], dir = files.dirs[0];
    const { expected, text, segments } = daily(minutes);
    const edit = (name: string, change: (value: any) => void) => {
        const file = join(dir, name);
        const value = JSON.parse(readFileSync(file, 'utf8'));
        change(value);
        writeFileSync(file, JSON.stringify(value));
    };
    edit('transcription.json', x => Object.assign(x.transcript, { text, segments, diarize: true, language: 'ru' }));
    edit('session.json', x => {
        x.meetingName = 'PIM Daily';
        x.endedAt = new Date(files.createdMs(0) + minutes * 60000).toISOString();
    });
    files.jira.override = ({ path }) => {
        if (path === 'project/PIM' || path === 'project/27') return Response.json({ id: '27', key: 'PIM', name: 'Synthetic' });
    };
    // Two consecutive captures per minute. Minute 1 is a deliberate conflict.
    const detections = new Map<string, { number: number; capturedAtMs: number }[]>();
    for (let m = 0; m < minutes; m++) {
        const issueKey = ['PIM-1234', 'PIM-999', 'PIM-1234'][m % 3];
        const frames = detections.get(issueKey) ?? [];
        for (const offset of [0, 1]) frames.push({
            number: m * 4 + offset + 1, capturedAtMs: files.createdMs(0) + m * 60000 + offset * 15000,
        });
        detections.set(issueKey, frames);
    }
    const report = { provider: 'fixture', model: 'vision', screenshots: minutes * 4,
        detections: Array.from(detections, ([issueKey, frames]) => ({ issueKey, frames })) };
    new ScopedStore(root).write(['plugins', 'ai-screen-analysis', scenarioStorageKey('jira-issue-keys', mid) + '.json'],
        { status: 'completed', result: report });
    return { ...files, expected, text, segments, mid };
}
