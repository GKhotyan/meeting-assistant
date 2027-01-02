import type {
    Args, Attempt, Begun, Command, Context, Correction, Detail, Failure, Guard, MeetingObservations, ObservationCounts, Output,
    Processing, Published, ResultMeta, Scope, Stop
} from './contracts';
import type { Database } from './database';
import { codeOf, ensure } from './errors';
import { decisions, loadPacket, materialize, requireAccess } from './projection';
import { meetingObservations } from './meeting-observations';
import { metadata, metaFields, Pages } from './queries';
import { integrity, rebuild, transaction } from './schema';
import { bytes, digest, freshness, inputHash, normalize, profileHash, validateCommand } from './validation';

type Key = [number, string];
type State = Processing & { createdMs: number };
const attemptFields = `seq,run,input_hash inputHash,transcript_ver transcriptVer,profile_hash profileHash,
    base_edit baseEdit,started_ms startedMs,ended_ms endedMs,status,error`;

function compare(state: Processing, p: Guard) {
    ensure(state.rev === p.expectedRev && state.editRev === p.expectedEdit, 'conflict');
}

export class Repository {
    private db;
    private pages;
    private counts = new Map<string, ObservationCounts | undefined>();
    constructor(private file: Database) {
        this.db = file.db;
        this.pages = new Pages(this.db);
    }

    private scope(s: Scope, create = false) {
        const args = [s.localProject, s.site, s.jiraProject, s.connectionId, s.scopeRev];
        if (create) this.db.prepare(`INSERT INTO scope(local_project,site,jira_project,connection_id,scope_rev)
            VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`).run(...args);
        return (this.db.prepare(`SELECT sid,epoch FROM scope WHERE
            (local_project,site,jira_project,connection_id,scope_rev)=(?,?,?,?,?)`).get(...args) as
            { sid: number; epoch: number } | undefined) ?? { sid: 0, epoch: 0 };
    }

    private attempt(key: Key, run?: string) {
        const sql = 'SELECT ' + attemptFields + ' FROM attempt WHERE sid=? AND mid=? ' +
            (run ? 'AND run=?' : 'ORDER BY seq DESC LIMIT 1');
        return this.db.prepare(sql).get(...key, ...(run ? [run] : [])) as Attempt | undefined;
    }

    private state(key: Key, ctx: Context): State {
        const meeting = this.db.prepare(`SELECT rev,edit_rev editRev,created_ms createdMs FROM meeting
            WHERE sid=? AND mid=?`).get(...key) as { rev: number; editRev: number; createdMs: number } | undefined;
        const row = this.db.prepare(`SELECT ${metaFields} FROM result r JOIN attempt a ON a.seq=r.seq
            WHERE r.sid=? AND r.mid=?`).get(...key);
        const saved = row ? metadata(row as Parameters<typeof metadata>[0]) : null;
        if (meeting && ctx.current && ctx.current !== 'unverified' && ctx.current.createdMs !== undefined)
            ensure(meeting.createdMs === ctx.current.createdMs, 'denied');
        const pendingCorrections = Number(this.db.prepare(`SELECT count(*) n FROM correction
            WHERE sid=? AND mid=? AND disposition='pending'`).get(...key)!.n);
        return {
            ...(meeting ?? { rev: 0, editRev: 0, createdMs: 0 }), latest: this.attempt(key) ?? null, saved,
            fresh: freshness(saved, ctx.current ?? null, !!pendingCorrections), pendingCorrections
        };
    }

    private detail(key: Key, state: State, ctx: Context): Detail {
        const { createdMs, ...processing } = state;
        const edits = decisions(this.db, key, true);
        const corrections = edits.map(({ issueContext, reassigned, ...e }) => e);
        if (!state.saved) return { ...processing, original: null, effective: null, corrections };
        const data = loadPacket(this.db, key, { ...state.saved, createdMs, mid: key[1] }, edits);
        requireAccess(data.original, edits, new Set(ctx.issueIds));
        const result = { ...processing, ...data, corrections };
        ensure(bytes(result) <= 8 * 1024 * 1024, 'too-large');
        return result;
    }

    private observations(key: Key, state: State, ctx: Context): MeetingObservations {
        const { saved, editRev, fresh, createdMs } = state;
        const view = { saved, editRev, fresh };
        if (!saved) return { ...view, limited: false, groups: [] };
        try {
            const edits = decisions(this.db, key);
            const data = loadPacket(this.db, key, { ...saved, createdMs, mid: key[1] }, edits);
            return { ...view, ...meetingObservations(data, edits, ctx.issueKeys ?? []) };
        } catch (error) {
            if (codeOf(error) !== 'too-large') throw error;
            return { ...view, limited: true, groups: [] };
        }
    }

    private viewCounts(key: Key, state: State, ctx: Context, ticket: string) {
        if (!state.saved || state.latest?.status === 'running') return;
        const version = JSON.stringify([key, ticket, state.saved.run, state.editRev]);
        if (this.counts.has(version)) return this.counts.get(version);
        const view = this.observations(key, state, ctx);
        const groups = view.groups;
        const observations = groups.flatMap(group => group.observations);
        const counts = view.limited ? undefined : {
            observations: observations.length,
            issues: groups.filter(group => group.issueId !== null).length,
            unlinked: groups.find(group => group.issueId === null)?.observations.length ?? 0,
            blockers: observations.filter(o => o.kind === 'blocker').length,
            decisions: observations.filter(o => o.kind === 'decision').length,
            risks: observations.filter(o => o.kind === 'risk').length,
        };
        // Status keeps its aggregate contract without rereading the packet on each poll.
        if (this.counts.size >= 128) this.counts.delete(this.counts.keys().next().value!);
        this.counts.set(version, counts);
        return counts;
    }

    private advance(key: Key, edit = false) {
        this.db.prepare('UPDATE meeting SET rev=rev+1,edit_rev=edit_rev+? WHERE sid=? AND mid=?').run(Number(edit), ...key);
        this.db.prepare('UPDATE scope SET epoch=epoch+1 WHERE sid=?').run(key[0]);
    }

    private begin(p: Args<'beginAttempt'>, ctx: Context): Begun {
        const { access, mid, createdMs, run, input } = p;
        const key: Key = [this.scope(access.scope, true).sid, mid];
        const hash = inputHash(access.scope, mid, createdMs, input);
        this.db.prepare('INSERT INTO meeting(sid,mid,created_ms) VALUES(?,?,?) ON CONFLICT DO NOTHING').run(...key, createdMs);
        const state = this.state(key, ctx);
        ensure(createdMs === state.createdMs, 'conflict');
        const prior = this.attempt(key, run);
        if (prior) {
            ensure(prior.inputHash === hash, 'conflict');
            return { action: 'existing', attempt: prior, rev: state.rev };
        }
        compare(state, p);
        ensure(state.latest?.status !== 'running', 'conflict');
        ensure(freshness(input, ctx.current ?? null, false).state === 'current', 'stale');
        if (!p.force && state.saved?.inputHash === hash) return { action: 'reuse', saved: state.saved };
        // Before dispatch, require coverage of both original and corrected links.
        // An empty model response is still valid when the same issues were considered.
        if (state.saved && ctx.writeIds) {
            const candidates = new Set(ctx.writeIds);
            const prior = this.db.prepare(`SELECT issue_id, json_extract(original_link,'$.issueId') original
                FROM mention WHERE sid=? AND mid=?`).all(...key);
            for (const { issue_id, original } of prior)
                ensure((!issue_id || candidates.has(String(issue_id))) &&
                    (!original || candidates.has(String(original))), 'incomplete');
        }
        this.db.prepare(`INSERT INTO attempt(sid,mid,run,input_hash,transcript_ver,profile_hash,base_edit,started_ms,status)
            VALUES(?,?,?,?,?,?,?,?,'running')`).run(...key, run, hash, input.transcriptVer, profileHash(input), state.editRev, ctx.now);
        this.advance(key);
        return { action: 'started', attempt: this.attempt(key, run)!, rev: state.rev + 1 };
    }

    private finish(p: Stop, now: number): Attempt {
        const key: Key = [this.scope(p.scope).sid, p.mid];
        const attempt = this.attempt(key, p.run);
        ensure(attempt, 'missing');
        if (attempt.status !== 'running') {
            ensure(attempt.status === p.status && attempt.error === p.error, 'conflict');
            return attempt;
        }
        this.db.prepare("UPDATE attempt SET status=?,error=?,ended_ms=? WHERE seq=? AND status='running'")
            .run(p.status, p.error, now, attempt.seq);
        this.advance(key);
        return this.attempt(key, p.run)!;
    }

    private publish(p: Args<'saveMeetingResult'>, ctx: Context, admit: () => void): Published {
        const { mid, input, run, access } = p;
        const { profile, transcriptVer } = input;
        ensure(ctx.source, 'stale');
        const packet = normalize(p.packet, transcriptVer, ctx.source);
        const allowed = new Set(ctx.issueIds);
        // A model result can only link to candidates in its reviewed request.
        requireAccess(packet, [], ctx.writeIds ? new Set(ctx.writeIds) : allowed);
        const outputHash = digest('output', packet);
        return transaction(this.db, () => {
            const sid = this.scope(access.scope).sid;
            const key: Key = [sid, mid];
            const state = this.state(key, ctx);
            const { createdMs, saved, latest } = state;
            const hash = inputHash(access.scope, mid, createdMs, input);
            if (saved?.run === run) {
                ensure(saved.inputHash === hash && saved.outputHash === outputHash, 'conflict');
                return { action: 'existing', saved, rev: state.rev };
            }
            compare(state, p);
            ensure(latest?.run === run && latest.status === 'running' && latest.baseEdit === state.editRev &&
                latest.inputHash === hash && p.expectedPreviousRun === (saved?.run ?? null), 'conflict');
            ensure(saved?.coverage !== 'complete' || input.coverage === 'complete', 'conflict');
            ensure(freshness(input, ctx.current ?? null, false).state === 'current', 'stale');
            ensure(this.db.prepare("UPDATE attempt SET status='succeeded',ended_ms=? WHERE seq=? AND status='running'")
                .run(ctx.now, latest.seq).changes === 1, 'conflict');
            this.db.prepare('DELETE FROM result WHERE sid=? AND mid=?').run(...key);
            this.db.prepare('INSERT INTO result VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1)').run(...key, latest.seq, createdMs,
                ctx.now, profile.extractor, profile.promptHash, profile.model, profile.paramsHash, profile.destinationHash,
                input.sourcesHash, input.coverage, outputHash);
            const meta: ResultMeta = { ...input, run, seq: latest.seq, savedMs: ctx.now, outputHash, inputHash: hash, format: 1 };
            materialize(this.db, sid, { ...meta, mid, createdMs, ...packet }, decisions(this.db, key), allowed);
            this.advance(key);
            return { action: saved ? 'replaced' : 'inserted', saved: meta, rev: state.rev + 1 };
        }, admit);
    }

    private edit(p: Args<'saveManualCorrection'>, ctx: Context): Correction {
        const { access, mid, patch, cid, baseRun, anchor } = p;
        const key: Key = [this.scope(access.scope).sid, mid];
        const state = this.state(key, ctx);
        const d = this.detail(key, state, ctx);
        const prior = d.corrections.find(e => e.cid === cid);
        if (prior) {
            ensure(prior.baseRun === baseRun && prior.anchor === anchor &&
                digest('patch', prior.patch) === digest('patch', patch), 'conflict');
            return prior;
        }
        compare(state, p);
        ensure(d.original && d.effective && d.saved?.run === baseRun, 'conflict');
        ensure(ctx.current && ctx.current !== 'unverified' && ctx.current.transcriptVer === d.saved.transcriptVer, 'stale');
        const ref = patch.target === 'link' ? d.effective.mentions.find(m => m.anchor === anchor)?.ref :
            d.effective.observations.find(o => o.anchor === anchor)?.ref;
        ensure(ref, 'conflict');
        const m = (patch.target === 'link' ? d.original : d.effective).mentions.find(x => x.ref === ref)!;
        if (patch.target === 'link' && patch.value.issueId) ensure(ctx.issueIds.includes(patch.value.issueId), 'denied');
        if (patch.target === 'fact') ensure(m.resolution.link === 'verified', 'conflict');
        const previous = d.effective.mentions.find(x => x.ref === ref)!.resolution;
        const reassigned = patch.target === 'link' && (
            (previous.issueId !== null && previous.issueId !== patch.value.issueId) ||
            d.effective.observations.some(o => o.ref === ref && o.review));
        this.db.prepare(`UPDATE correction SET disposition='superseded' WHERE sid=? AND mid=? AND target=?
            AND anchor=? AND disposition<>'superseded'`).run(...key, patch.target, anchor);
        this.db.prepare(`INSERT INTO correction VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'applied')`).run(...key, cid, patch.target,
            anchor, baseRun, d.saved.transcriptVer, state.editRev + 1, ctx.now, m.resolution.issueId, Number(reassigned), JSON.stringify(patch));
        this.db.prepare('DELETE FROM mention WHERE sid=? AND mid=?').run(...key);
        const edits = decisions(this.db, key);
        materialize(this.db, key[0], d.original, edits, new Set(ctx.issueIds));
        this.advance(key, true);
        return {
            cid, anchor, baseRun, patch, transcriptVer: d.saved.transcriptVer, editRev: state.editRev + 1,
            editedMs: ctx.now, disposition: 'applied'
        };
    }

    private remove(mid: string) {
        this.db.prepare('UPDATE scope SET epoch=epoch+1 WHERE sid IN (SELECT sid FROM meeting WHERE mid=?)').run(mid);
        const deletedPartitions = Number(this.db.prepare('DELETE FROM meeting WHERE mid=?').run(mid).changes);
        for (const table of ['meeting', 'attempt', 'result', 'mention', 'observation', 'evidence', 'correction'])
            ensure(!this.db.prepare('SELECT 1 FROM ' + table + ' WHERE mid=? LIMIT 1').get(mid), 'corrupt');
        return { deletedPartitions };
    }

    execute(c: Command, ctx: Context, admit: () => void): Output | Promise<Output> {
        const size = this.file.check();
        const margin = 16 * 1024 * 1024;
        const journal = Math.min(size, margin);
        validateCommand(c);
        const write = <T>(fn: () => T) => transaction(this.db, fn, admit);
        switch (c.op) {
            case 'backup': return this.file.backup(c.p.destination);
            case 'checkIntegrity': return integrity(this.db);
            case 'rebuildIndex': this.file.space(2 * size); return write(() => rebuild(this.db));
            case 'deleteMeetingData': return write(() => this.remove(c.p.mid));
            case 'finishUnsuccessful': return write(() => this.finish(c.p, ctx.now));
            case 'beginAttempt': this.file.space(); return write(() => this.begin(c.p, ctx));
            case 'saveManualCorrection': this.file.space(margin + journal); return write(() => this.edit(c.p, ctx));
            case 'saveMeetingResult': {
                try {
                    // Reserve headroom for the previous packet's rollback journal as well.
                    this.file.space(Math.max(margin, 4 * bytes(c.p.packet)) + journal);
                    return this.publish(c.p, ctx, admit);
                } catch (e) {
                    const code = codeOf(e);
                    if (code !== 'uncertain' && code !== 'corrupt') {
                        const { mid, run, access } = c.p;
                        const error: Failure = code === 'space' || code === 'denied' || code === 'io' ? code :
                            code === 'conflict' || code === 'stale' ? 'stale' : 'invalid';
                        const attempt = this.attempt([this.scope(access.scope).sid, mid], run);
                        if (attempt?.status === 'running') transaction(this.db, () => this.finish({
                            scope: access.scope, mid, run, status: code === 'cancelled' ? 'cancelled' : 'failed', error,
                        }, ctx.now));
                    }
                    throw e;
                }
            }
        }
        const { sid, epoch } = this.scope(c.p.access.scope);
        this.db.exec('BEGIN');
        try {
            if (c.op === 'getIssueHistory' || c.op === 'getIssueInsightMatches' || c.op === 'getIssueMeetings' || c.op === 'getIssuesByMeeting')
                return this.pages.read(c, ctx, sid, epoch);
            const key: Key = [sid, c.p.mid];
            const state = this.state(key, ctx);
            if (c.op === 'getMeetingResult') return this.detail(key, state, ctx);
            if (c.op === 'getMeetingObservations') return this.observations(key, state, ctx);
            if (c.op === 'checkFreshness') return freshness(state.saved, c.p.current, !!state.pendingCorrections);
            const { createdMs, ...processing } = state;
            return c.op === 'getProcessingState' && c.p.view ? {
                ...processing, counts: this.viewCounts(key, state, ctx, c.p.access.ticket),
            } : processing;
        } finally { this.db.exec('ROLLBACK'); }
    }
}
