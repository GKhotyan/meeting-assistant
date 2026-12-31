import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Batch, Candidate, Command, Context, Fact, IssueMatch, Pair, ResultMeta, Row } from './contracts';
import { ensure, StorageError } from './errors';
import { readableObservations } from './meeting-observations';
import { decisions, loadPacket, evidenceFields, fragments, type Span } from './projection';
import { asFact, bytes, digest, spoken, validateFact, verifiedDedup } from './validation';

export const metaFields = `r.seq,a.run,a.input_hash inputHash,a.transcript_ver transcriptVer,r.saved_ms savedMs,
    r.extractor,r.model,r.prompt_hash promptHash,r.params_hash paramsHash,r.destination_hash destinationHash,
    r.sources_hash sourcesHash,r.coverage,r.output_hash outputHash,r.format`;
type Flat = Omit<ResultMeta, 'profile'> & ResultMeta['profile'];
export function metadata(r: Flat): ResultMeta {
    const { seq, run, inputHash, transcriptVer, savedMs, extractor, model, promptHash, paramsHash, destinationHash,
        sourcesHash, coverage, outputHash, format } = r;
    return {
        seq, run, inputHash, transcriptVer, savedMs, profile: { extractor, model, promptHash, paramsHash, destinationHash },
        sourcesHash, coverage, outputHash, format
    };
}

type PageCommand = Extract<Command, { op: 'getIssueHistory' | 'getIssueInsightMatches' | 'getIssueMeetings' | 'getIssuesByMeeting' }>;
type Position = (string | number)[];
type Cursor = { key: string; after: Position; expires: number };
type RecordRow = Flat & Fact & {
    discussionOrder: number; mid: string; issueId: string; createdMs: number; roles: string; occurrences: number; pending: number;
    ref: string; oid: string; origin: Row['origin']; spokenMs: number | null; spelling: string;
    manual: number; editRev: number;
    factPatch: string | null; originalFact: string; dedup: string;
};

// Keep the issue range outermost even after ANALYZE. The type index alone is
// inappropriate for one issue among thousands of meetings.
export function pageQuery(c: PageCommand, sid: number, after?: Position, ids: string[] = []) {
    const history = c.op === 'getIssueHistory';
    const matches = c.op === 'getIssueInsightMatches';
    const reverse = c.op === 'getIssuesByMeeting';
    const speech = history && c.p.clock === 'speech';
    const clock = speech ? 'o.spoken_ms' : 'm.created_ms';
    // Descending keyset scan over by_issue. Negate the first known offset so
    // speech runs forward within a meeting, followed by untimed observations.
    const display = 'meetingView' in c.p;
    const order = display ? 'm.created_ms,m.mid,discussionOrder,m.ref,o.oid' :
        history ? clock + ',m.mid,m.ref,o.oid' : matches ? 'm.issue_id,m.created_ms,m.mid' :
            reverse ? 'm.issue_id' : 'm.created_ms,m.mid';
    const where = ["m.link='verified'", 'm.sid=?'];
    const args: SQLInputValue[] = [sid];
    if (reverse) {
        where.push('m.mid=?', 'm.issue_id IN (SELECT value FROM json_each(?))');
        args.push(c.p.mid, JSON.stringify(ids));
    } else if (matches) {
        where.push('m.issue_id IN (SELECT value FROM json_each(?))', "m.role='discussion'",
            'EXISTS(SELECT 1 FROM observation o WHERE (o.sid,o.mid,o.ref)=(m.sid,m.mid,m.ref) AND o.review=0)');
        args.push(JSON.stringify(c.p.issueIds));
    } else {
        where.push('m.issue_id=?');
        args.push(c.p.issueId);
        if (c.p.period) {
            where.push(clock + '>=?', clock + '<?');
            args.push(c.p.period.fromMs, c.p.period.toMs);
        }
        if (history || c.p.discussionOnly) where.push("m.role='discussion'");
    }
    if (history) {
        const q = c.p;
        where.push('o.review=0');
        if (speech) where.push('o.spoken_ms IS NOT NULL');
        if (q.kinds) {
            where.push('o.kind IN (' + q.kinds.map(() => '?').join(',') + ')');
            args.push(...q.kinds);
        }
        for (const field of ['certainty', 'state', 'category'] as const) {
            if (q[field] !== undefined) { where.push('o.' + field + '=?'); args.push(q[field]); }
        }
    }
    if (after) {
        where.push('(' + order + (display ? ') < (' : ') > (') + after.map(() => '?').join(',') + ')');
        args.push(...after);
    }
    // A previous rejection may have no identifiable counterpart after a transcript change.
    where.push(`NOT EXISTS(SELECT 1 FROM correction c WHERE c.sid=m.sid AND c.mid=m.mid
        AND c.disposition='pending' AND c.target='link')`);
    const columns = history ? `m.ref,m.spelling,o.oid,o.kind,o.body,o.origin,o.category,o.certainty,o.state,
        o.episode_id episodeId,o.event_ms eventMs,o.event_basis eventBasis,o.spoken_ms spokenMs,h.edit_rev editRev,
        m.method='manual' AS manual,o.dedup,o.original_fact originalFact,
        (SELECT c.patch FROM correction c WHERE c.sid=m.sid AND c.mid=m.mid
            AND c.target='fact' AND c.anchor=o.anchor AND c.disposition='applied' AND c.disposition<>'superseded') factPatch`
        : matches ? '' : 'group_concat(DISTINCT m.role) roles,count(*) occurrences';
    const discussionOrder = display ? `COALESCE(-(SELECT min(e.start_ms) FROM evidence e
        WHERE (e.sid,e.mid,e.oid)=(o.sid,o.mid,o.oid)), -${Number.MAX_SAFE_INTEGER}) discussionOrder,` : '';
    const sql = `SELECT ${discussionOrder}m.created_ms createdMs,m.mid,m.issue_id issueId,${columns && columns + ','}${metaFields},
        EXISTS(SELECT 1 FROM correction c WHERE c.sid=m.sid AND c.mid=m.mid AND c.disposition='pending') pending
        FROM mention m ${reverse ? '' : 'INDEXED BY by_issue'}
        ${history ? 'CROSS JOIN observation o INDEXED BY by_mention ON (o.sid,o.mid,o.ref)=(m.sid,m.mid,m.ref)' : ''}
        CROSS JOIN result r ON (r.sid,r.mid)=(m.sid,m.mid)
        CROSS JOIN attempt a ON a.seq=r.seq
        CROSS JOIN meeting h ON (h.sid,h.mid)=(m.sid,m.mid)
        WHERE ${where.join(' AND ')}
        ${history ? '' : 'GROUP BY ' + order}
        ORDER BY ${display ? order.split(',').map(field => field + ' DESC').join(',') : order} LIMIT ?`;
    args.push((c.p.limit ?? 50) + 1);
    return { sql, args };
}

export class Pages {
    private cursors = new Map<string, Cursor>();
    constructor(private db: DatabaseSync) { }

    read(c: PageCommand, ctx: Context, sid: number, epoch: number): Batch {
        const { cursor, limit = 50, ...query } = c.p;
        const key = digest('cursor', c.op, query, ctx.generation, epoch);
        const previous = cursor ? this.cursors.get(cursor) : undefined;
        if (cursor) ensure(previous?.key === key && previous.expires > Date.now(), 'cursor');
        const { sql, args } = pageQuery(c, sid, previous?.after, ctx.issueIds);
        const rows = this.db.prepare(sql).all(...args) as RecordRow[];
        const spans = this.db.prepare('SELECT ' + evidenceFields + ' FROM evidence WHERE sid=? AND mid=? AND oid=? ORDER BY pos');
        const candidates: Candidate[] = [];
        let size = 512, next = null, consumed = 0;
        const matches = c.op === 'getIssueInsightMatches';
        let visible: { mid: string; ids: Set<string> } | undefined;
        let after: Position | undefined;
        for (const r of rows.slice(0, limit)) {
            const meta = metadata(r);
            const { mid, createdMs, issueId } = r;
            const base = { mid, createdMs, issueId, fresh: { state: 'unavailable', reason: 'unverified' } as const };
            let item: IssueMatch | Pair | Row;
            if (c.op === 'getIssueHistory') {
                const { run, transcriptVer, extractor, coverage, editRev, spelling, spokenMs, ref, oid, origin, kind, body,
                    category, certainty, state, episodeId, eventMs, eventBasis } = r;
                const evidence = fragments(spans.all(sid, mid, oid) as Span[], transcriptVer);
                ensure(spoken(evidence[0]) === spokenMs, 'corrupt');
                item = {
                    ...base, run, transcriptVer, extractor, coverage, editRev, spelling, spokenMs, ref, oid, origin, kind, body,
                    category, certainty, state, episodeId, eventMs, eventBasis, corrected: !!r.manual || !!r.factPatch, evidence
                };
                try {
                    const expected = r.factPatch ? JSON.parse(r.factPatch).value : JSON.parse(r.originalFact);
                    validateFact(item);
                    ensure(isDeepStrictEqual(asFact(item), expected));
                    ensure(verifiedDedup(transcriptVer, issueId, item) === r.dedup);
                } catch { throw new StorageError('corrupt'); }
            } else if (matches) {
                item = base;
            } else {
                item = { ...base, occurrences: r.occurrences, roles: r.roles.split(',').sort() as Pair['roles'] };
            }
            size += bytes(item) + 128;
            if (size > 256 * 1024) { ensure(after, 'too-large'); break; }
            consumed++;
            if (matches || 'meetingView' in c.p) {
                if (visible?.mid !== mid) {
                    const key: [number, string] = [sid, mid];
                    const edits = decisions(this.db, key);
                    const data = loadPacket(this.db, key, { ...meta, mid, createdMs }, edits);
                    const readable = readableObservations(data, edits, ctx.issueKeys ?? []);
                    if (matches) {
                        const refs = new Set(readable.map(o => o.ref));
                        const ids = new Set<string>();
                        for (const { ref, role, resolution } of data.effective.mentions) {
                            if (role === 'discussion' && resolution.link === 'verified' && refs.has(ref))
                                ids.add(resolution.issueId);
                        }
                        visible = { mid, ids };
                    } else {
                        visible = { mid, ids: new Set(readable.map(o => o.oid)) };
                    }
                }
                after = matches ? [issueId, createdMs, mid] : [createdMs, mid, r.discussionOrder, r.ref, r.oid];
                if (visible.ids.has(matches ? issueId : r.oid))
                    candidates.push({ item, meta, pending: !!r.pending });
                continue;
            }
            candidates.push({ item, meta, pending: !!r.pending });
            after = c.op === 'getIssueHistory' ? [c.p.clock === 'speech' ? r.spokenMs! : createdMs, mid, r.ref, r.oid] :
                c.op === 'getIssueMeetings' ? [createdMs, mid] : [issueId];
        }
        if (after && rows.length > consumed) {
            next = randomUUID();
            if (this.cursors.size >= 1024) this.cursors.delete(this.cursors.keys().next().value!);
            this.cursors.set(next, { key, after, expires: Date.now() + 600000 });
        }
        return { candidates, next };
    }
}
