export const fields = {
    meeting_key: 'Meeting key',
    meeting_name: 'Meeting name',
    created_at: 'Created at',
    summary: 'Summary text',
    model: 'Summary model',
} as const;

export type Field = keyof typeof fields;
export type Mapping = { field: Field; key: string };
export const defaultMapping: Mapping[] = [
    { field: 'meeting_key', key: 'meeting_key' },
    { field: 'summary', key: 'summary' },
    { field: 'model', key: 'model' },
];

export function parseMapping(input: unknown): Mapping[] | undefined {
    if (!Array.isArray(input) || !input.length || input.length > Object.keys(fields).length) return;
    const keys = new Set<string>();
    const mapping: Mapping[] = [];
    for (const row of input) {
        if (!row || typeof row !== 'object' || typeof row.field !== 'string' || !Object.hasOwn(fields, row.field) ||
            typeof row.key !== 'string' || !row.key.trim() || row.key !== row.key.trim() ||
            row.key.length > 100 || keys.has(row.key)) return;
        keys.add(row.key);
        mapping.push({ field: row.field as Field, key: row.key });
    }
    return mapping;
}

// Python's str.strip() and re whitespace include the four information separators.
const whitespace = /[\p{White_Space}\x1c-\x1f]+/gu;
const trim = (text: string) => text.replace(/^[\p{White_Space}\x1c-\x1f]+|[\p{White_Space}\x1c-\x1f]+$/gu, '');

export function meetingKey(meetingName: string, createdAt: string): string {
    const title = trim(meetingName);
    const parts = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.exec(createdAt);
    const timestamp = Date.parse(createdAt.replace(',', '.'));
    if (!title || !parts || !Number.isFinite(timestamp) || +parts[1] === 0 || +parts[4] > 23 ||
        new Date(parts[1] + '-' + parts[2] + '-' + parts[3] + 'T00:00:00Z').getUTCDate() !== +parts[3])
        throw Error('Invalid meeting name or creation date');
    const date = new Date(timestamp + 3 * 60 * 60 * 1000).toISOString();
    if (date.length !== 24 || date.startsWith('0000')) throw Error('Invalid meeting date');
    return title.toLowerCase().replace(whitespace, '-') + ':' + date.slice(0, 10);
}

export function payload(mapping: readonly Mapping[], values: Record<Field, string | null>): Record<string, string | null> {
    return Object.fromEntries(mapping.map(({ field, key }) => [key, values[field]]));
}
