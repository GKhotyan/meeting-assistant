export const transcriptSourceId = 'transcript';

const taskCue = /(?:задач(?:к?[аиуе]|к?ой|ам|ами|ах)?|тикет(?:а|у|е|ом|ы)?|баг(?:а|у|е|ом|и)?|issue|task|ticket|bug)[ \t]+(?:(?:номер|number)[ \t]+)?(?:[№#][ \t]*)?/;
const letterNames = 'эй би си ди и эф джи эйч ай джей кей эл эм эн о пи кью ар эс ти ю ви дабл-ю икс уай зед'.split(' ');
const explicitKey = /([a-z][a-z0-9_]{0,126})[ \t]*-[ \t]*/;
// Keep split pairs on one line and reject clock, decimal and date prefixes.
const issueNumber = /([1-9]\d[ \t]+\d{2}|[1-9]\d{0,9})(?![\p{L}\p{N}_]|[.:/,-]\d)/u;

export function transcriptKeys(text: string, project?: string) {
    const prefixes = [explicitKey.source];
    if (project && /^[A-Z][A-Z0-9_]{0,127}$/.test(project)) {
        prefixes.push(taskCue.source, project + '[ \\t]+');
        // Some Russian transcripts spell out a short project key, e.g. "эм си 4059".
        if (/^[A-Z]{2,6}$/.test(project)) {
            const letters = [...project].map(letter => letterNames[letter.charCodeAt(0) - 65]);
            prefixes.push(letters.join('[ \\t]+') + '[ \\t]+');
        }
    }
    const mention = new RegExp('(?<![\\p{L}\\p{N}_])(?:' + prefixes.join('|') + ')' + issueNumber.source, 'giu');
    const keys = new Set<string>();
    for (const [, explicit, number] of text.matchAll(mention)) {
        const key = (explicit || project || '').toUpperCase() + '-' + number.replace(/[ \t]/g, '');
        if (key.length <= 128 && /^[A-Z][A-Z0-9_]*-\d+$/.test(key)) keys.add(key);
        if (keys.size >= 50) break;
    }
    return [...keys];
}
