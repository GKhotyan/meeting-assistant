import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { summaryText } from '../../src/core/summary/saved-summary';
import { createBuiltInPlugins } from '../../src/plugins';
import { meetingKey, parseMapping, payload } from '../../src/plugins/outgoing-webhooks/profile';

const structured = JSON.parse(readFileSync(join(__dirname, '../fixtures/outgoing-webhook-summary.json'), 'utf8'));
const reference = readFileSync(join(__dirname, '../fixtures/outgoing-webhook-summary.md'), 'utf8');

test('outgoing webhooks register disabled by default', () => {
    const plugin = createBuiltInPlugins().find(plugin => plugin.manifest.id === 'outgoing-webhooks');
    assert.ok(plugin);
    assert.equal(plugin.manifest.enabledByDefault, false);
});

test('meeting keys switch dates at midnight in fixed UTC+3 and match Python whitespace', () => {
    assert.equal(meetingKey('\u0085ЕЖЕНЕДЕЛЬНЫЙ\u001c\tСинк ', '2026-11-30T20:59:59.999Z'), 'еженедельный-синк:2026-11-30');
    assert.equal(meetingKey('  ЕЖЕНЕДЕЛЬНЫЙ   Синк\n', '2026-11-30T21:00:00Z'), 'еженедельный-синк:2026-12-01');
    assert.equal(meetingKey('Синк', '2026-11-30T16:00:00-05:00'), 'синк:2026-12-01');
    assert.throws(() => meetingKey('Синк', '2026-11-30T21:00:00'));
    assert.throws(() => meetingKey('Синк', '2026-02-30T21:00:00Z'));
    assert.throws(() => meetingKey('\u0085\u001c', '2026-11-30T21:00:00Z'));
});

test('saved text is preserved byte for byte and preferred to structured content', () => {
    assert.equal(summaryText({ ...structured, text: '\n  Текст резюме встречи\n' }), '\n  Текст резюме встречи\n');
    assert.equal(summaryText({ ...structured, text: '\u0085 ' }), undefined);
    assert.equal(summaryText({ general: { overview: [{ text: ' ' }] } }), undefined);
});

test('structured summary matches the Meeting Analyzer Markdown reference', () => {
    assert.equal(summaryText(structured), reference);
});

test('custom keys are unique and safe as own JSON properties', () => {
    assert.equal(parseMapping([{ field: 'unknown', key: 'name' }]), undefined);
    assert.equal(parseMapping([{ field: ['summary'], key: 'name' }]), undefined);
    assert.equal(parseMapping([{ field: 'summary', key: 'x' }, { field: 'meeting_key', key: 'x' }]), undefined);
    const mapping = parseMapping([{ field: 'summary', key: '__proto__' }, { field: 'meeting_name', key: 'name' }])!;
    assert.equal(JSON.stringify(payload(mapping, {
        meeting_key: '', meeting_name: 'Demo', created_at: '', summary: 'Notes', model: null,
    })), '{"__proto__":"Notes","name":"Demo"}');
});
