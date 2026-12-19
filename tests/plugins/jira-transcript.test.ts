import assert from 'node:assert/strict';
import test from 'node:test';
import { transcriptKeys } from '../../src/plugins/jira/transcript';

test('Jira combines spoken number pairs with the linked project and deduplicates keys', () => {
    const text = 'Посмотрела задачку 40 59, по задаче 4059. MC 42. Ticket #345. fix-123. MC-4059.';
    assert.deepEqual(transcriptKeys(text, 'MC'), ['MC-4059', 'MC-42', 'MC-345', 'FIX-123']);
    assert.deepEqual(transcriptKeys('Эм си 4059. Эй би 12', 'MC'), ['MC-4059']);
    assert.deepEqual(transcriptKeys(text), ['FIX-123', 'MC-4059']);
});

test('Jira skips unrelated numbers, clock times and malformed keys and bounds lookups', () => {
    assert.deepEqual(transcriptKeys('В 12 30 обработали 4059 записей. Задача 12:30. MC-0 MC-12abc.', 'MC'), []);
    assert.equal(transcriptKeys(Array.from({ length: 60 }, (_, i) => 'ABC-' + (i + 1)).join(' ')).length, 50);
});
