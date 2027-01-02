import assert from 'node:assert/strict';
import test from 'node:test';
import { transcriptKeys, transcriptMentions } from '../../src/plugins/jira';
import { buildMeetingContext, contextAlgorithm, type ContextSource } from '../../src/plugins/issue-insights/context';
import { archive, prepared, provision } from './application';
import { ok, signal, sqliteTest, temp } from './fixture';
import { dailyArchive } from './pim-daily';

function context(text: string, lines: string[], extra: Partial<ContextSource> = {}) {
    return buildMeetingContext({
        meetingId: 'm', projectKey: 'PIM', createdMs: 1,
        versions: { algorithm: contextAlgorithm, transcript: 't', sources: 's', analytics: 'a', fingerprint: 'f' },
    }, {
        text, audioId: null, audioStartMs: null,
        segments: lines.map((text, i) => ({ text, startMs: 10000 * i, endMs: 10000 * i + 9000 })),
        ...extra,
    }, transcriptMentions, new Map());
}

test('positional matches preserve exact ranges, repeats, pronunciations and the independent Jira lookup limit', () => {
    const keys = Array.from({ length: 75 }, (_, i) => 'PIM-' + (i + 1));
    const text = '😀 ' + keys.join(', ') + '. PIM-1. Пи ай эм 12 34, задача 1234, PIM 1234, pim - 1234.';
    assert.deepEqual(transcriptKeys(text, 'PIM'), keys.slice(0, 50));
    const hits = [...transcriptMentions(text, 'PIM')];
    assert.equal(hits.length, 80);
    assert.deepEqual(hits.slice(-4).map(h => h.method), ['spelled', 'cue', 'project', 'explicit']);
    for (const h of hits) assert.equal(text.slice(h.firstChar, h.endChar), h.spelling);
    assert.equal(context(text, [text]).mentions.length, 80);
    assert.deepEqual([...transcriptMentions('В 12:45, 2026, задача 12:30, PIM-0, PIM-12abc, задача 12.03.2026', 'PIM')], []);
    assert.deepEqual([...transcriptMentions('задача 99, PIM 123, 1234')], []);
});

test('one mention across adjacent turns, exact local spans and separate later fragments', () => {
    const lines = ['До', 'По PIM-', '1234 есть вопрос.', 'PIM-1234', 'Ответ', 'Ещё', 'Да', 'Нет', 'Позже', 'PIM-1234'];
    const c = context(lines.join(' '), lines);
    assert.equal(c.mentions.length, 3);
    assert.deepEqual(c.mentions[0].parts, [
        { segment: 1, firstChar: 3, endChar: 7, quote: 'PIM-' },
        { segment: 2, firstChar: 0, endChar: 4, quote: '1234' },
    ]);
    assert.deepEqual(c.fragments.map(f => f.basis === 'segments' && [f.startMs, f.endMs, f.speechRefs.length]),
        [[0, 59000, 2], [70000, 99000, 1]]);
    assert.equal(c.mentions[0].startMs, 10000);
    assert.equal(c.mentions[0].endMs, 29000);
    assert.equal(c.issues[0].candidateIds.length, 0);
});

test('text only, segment only and ambiguous repetitions retain coordinates without invented timing', () => {
    const full = context('😀 PIM-42, PIM-42', []);
    assert.equal(full.fragments[0].basis, 'text');
    assert.equal(full.mentions[0].fullText?.firstChar, 3);
    assert.equal(full.mentions[1].startMs, null);
    const unmatched = context('PIM-1 PIM-1', ['PIM-1', 'PIM-2']);
    assert.equal(unmatched.ambiguous.length, 1);
    assert.equal(unmatched.mentions.length, 3);
    assert.deepEqual(unmatched.mentions.map(m => m.startMs), [null, null, 10000]);
    assert.equal(unmatched.mentions[2].fullText, null);
    const reversed = context('PIM-1 PIM-2', ['PIM-2', 'PIM-1']);
    assert.equal(reversed.ambiguous.length, 2);
    assert.deepEqual(reversed.mentions.map(m => m.startMs), [null, null]);
    assert.deepEqual(context('ничего', ['ничего']).issues, []);
    const gap = context('PIM-42', [], { segments: [
        { text: 'PIM-', startMs: 0, endMs: 1000 }, { text: '42', startMs: 15000, endMs: 16000 },
    ] });
    assert.equal(gap.mentions[0].startMs, null);
});

test('display points, estimated ends, unknown clock and adjacent speech use exact half-open boundaries', () => {
    const frames = [0, 9000, 10000, undefined].map((audioOffsetMs, i) => ({
        frameRef: String(i + 1), issueKey: 'PIM-1', sourceVersion: 'report', audioOffsetMs,
    }));
    const c = context('PIM-1 PIM-2', ['PIM-1', 'PIM-2'], { frames });
    assert.deepEqual(c.relations, [
        { kind: 'agreement', speechRef: 'speech-0', displayRef: 'frame-1' },
        { kind: 'conflict', speechRef: 'speech-1', displayRef: 'frame-3' },
    ]);
    assert.equal(c.displays[3].timing, 'unknown');
    const before = context('PIM-1', ['PIM-1'], { audioStartMs: 10000,
        frames: [{ ...frames[0], capturedAtMs: 5000, endCaptureMs: 10000 }] });
    assert.deepEqual(before.relations, []);
});

sqliteTest('18 minute PIM Daily through the host: independent labels, timing, conflicts, provenance and disable', async t => {
    const files = dailyArchive(temp(t));
    const app = files.start();
    t.after(() => app.services.close());
    const { api, plugins } = app;
    const access = await provision(app, files.project, 'PIM');
    const request = { mid: files.mid, access, signal };
    const calls = files.jira.calls.length;
    const baseline = await ok(api.extractContext(request));
    assert.equal(baseline.projectKey, 'PIM');
    assert.deepEqual(baseline.displays, []);
    await plugins.setEnabled('ai-screen-analysis', true);
    const c = await ok(api.extractContext(request));
    assert.deepEqual(baseline.mentions, c.mentions);
    assert.equal(c.versions.algorithm, contextAlgorithm);
    assert.notEqual(c.versions.fingerprint, baseline.versions.fingerprint);
    assert.equal(c.mentions.length, files.expected.length);
    assert.equal(new Set(c.mentions.map(m => m.ref)).size, c.mentions.length);
    for (const [i, expected] of files.expected.entries()) {
        const { key, spelling, firstChar, endChar, segment, local, startMs, endMs } = expected;
        const m = c.mentions[i];
        assert.deepEqual([m.key, m.spelling, m.fullText, m.startMs, m.endMs],
            [key, spelling, { firstChar, endChar }, startMs, endMs]);
        assert.deepEqual(m.parts, [{ segment, firstChar: local, endChar: local + spelling.length, quote: spelling }]);
        const fragment = c.fragments.find(f => f.speechRefs.includes(m.ref));
        assert.ok(fragment && fragment.basis === 'segments' && fragment.key === key);
        assert.equal(fragment.startMs, Math.max(0, startMs - 20000));
        assert.equal(fragment.endMs, endMs + 20000);
        const turn = c.segments.find(s => s.index === segment)!;
        assert.equal(turn.speaker, files.segments[segment].speaker);
        assert.equal(turn.text.slice(local, local + spelling.length), spelling);
    }
    const issue = c.issues.find(x => x.key === 'PIM-1234')!;
    assert.deepEqual(issue.candidateIds, ['1234']);
    assert.equal(issue.speechRefs.length, 4);
    assert.equal(issue.fragmentRefs.length, 4);
    assert.equal(c.displays.length, 36);
    assert.equal(c.displays[0].endMs, 15000);
    assert.equal(c.displays[0].sourceVersion, c.screen?.sourceVersion);
    assert.equal(c.issues.find(x => x.key === 'PIM-999')!.speechRefs.length, 0);
    assert.equal(c.relations.length, files.expected.length);
    // Only the three labeled turns at 00:00, 02:00 and 17:00 show the spoken task.
    for (const [i, expected] of files.expected.entries()) {
        const minute = expected.startMs / 60000;
        assert.deepEqual(c.relations[i], {
            speechRef: 'speech-' + i, displayRef: 'frame-' + (minute * 4 + 1),
            kind: [0, 2, 17].includes(minute) ? 'agreement' : 'conflict',
        });
    }
    assert.equal(JSON.stringify(c).includes(access.ticket), false);
    assert.deepEqual(await ok(api.extractContext(request)), c);
    assert.equal((await ok(api.getProcessingState(request))).latest, null);
    await plugins.setEnabled('ai-screen-analysis', false);
    assert.deepEqual(await ok(api.extractContext(request)), baseline);
    assert.equal(files.jira.calls.length, calls);
    t.diagnostic(JSON.stringify({ labeled: files.expected.length, segments: files.segments.length,
        issues: c.issues.length, fragments: c.fragments.length, conflicts: c.relations.filter(r => r.kind === 'conflict').length }));
});

sqliteTest('preview preserves the saved result and processing state and respects authorization and cancellation', async t => {
    const files = archive(temp(t));
    const app = files.start();
    t.after(() => app.services.close());
    const access = await provision(app, files.project);
    const request = { access, mid: files.mids[0], signal };
    await ok(app.api.saveMeetingResult(await prepared(app.api, access, request.mid)));
    const before = await ok(app.api.getMeetingResult(request));
    const c = await ok(app.api.extractContext(request));
    assert.equal(c.mentions.length, 3);
    assert.equal(c.issues[0].speechRefs.length, 2);
    assert.deepEqual(await app.api.extractContext({ ...request, signal: AbortSignal.abort() }), { ok: false, code: 'cancelled' });
    assert.deepEqual(await ok(app.api.getMeetingResult(request)), before);
    app.controller.setProject(request.mid, files.other);
    assert.equal((await app.api.extractContext(request)).ok, false);
    await app.plugins.setEnabled('issue-insights', false);
    assert.deepEqual(await app.api.extractContext(request), { ok: false, code: 'disabled' });
});
