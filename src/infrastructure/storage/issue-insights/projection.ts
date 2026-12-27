import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Correction, Detail, Evidence, Fact, Link, Mention, Observation, Packet, Saved } from './contracts';
import { ensure, StorageError } from './errors';
import { asFact, bytes, digest, mentionAnchor, normalize, signatures, spanHash, spoken, validateEvidence, validatePatch } from './validation';

type Decision = Correction & { issueContext: string | null; reassigned: number };
type Effective = NonNullable<Detail['effective']>;
type Key = [number, string];

export function decisions(db: DatabaseSync, key: Key, history = false) {
    const rows = db.prepare(`SELECT cid,anchor,base_run baseRun,transcript_ver transcriptVer,edit_rev editRev,
        edited_ms editedMs,patch,disposition,issue_context issueContext,reassigned,target FROM correction WHERE sid=? AND mid=?
        ${history ? '' : "AND disposition<>'superseded'"} ORDER BY edit_rev LIMIT 2001`).all(...key);
    ensure(rows.length <= 2000, 'too-large');
    return rows.map(({ patch, target, ...row }) => {
        try {
            const value = JSON.parse(String(patch));
            validatePatch(value);
            ensure(value.target === target);
            return { ...row, patch: value } as Decision;
        } catch { throw new StorageError('corrupt'); }
    });
}

export function requireAccess(packet: Packet, edits: Decision[], allowed: Set<string>) {
    const permitted = (l: Link) => !l.issueId || allowed.has(l.issueId);
    ensure(packet.mentions.every(m => permitted(m.resolution)) &&
        edits.every(e => (!e.issueContext || allowed.has(e.issueContext)) &&
            (e.patch.target !== 'link' || permitted(e.patch.value))), 'denied');
}

// Apply complete snapshots only to the same immutable anchor and issue context.
// Refs and oids are local to one extraction, never keys for carrying edits forward.
function project(saved: Saved, edits: Decision[], allowed?: Set<string>) {
    const v = saved.transcriptVer;
    const active = new Map(edits.filter(e => e.disposition !== 'superseded').map(e => [e.anchor, e]));
    const applied = new Set<string>();
    const originals = new Map(saved.mentions.map(m => [m.ref, m]));
    const mentions = saved.mentions.map(m => {
        const anchor = mentionAnchor(v, m);
        const edit = active.get(anchor);
        let resolution = m.resolution;
        if (edit?.patch.target === 'link' && edit.transcriptVer === v && (allowed || edit.disposition === 'applied')) {
            const value = edit.patch.value;
            if ((edit.issueContext === resolution.issueId || value.issueId === resolution.issueId || value.link === 'rejected') &&
                (!value.issueId || !allowed || allowed.has(value.issueId))) {
                resolution = value;
                applied.add(edit.cid);
            }
        }
        return { ...m, anchor, resolution };
    });
    const effective = new Map(mentions.map(m => [m.ref, m]));
    const unique = new Set<string>();
    const observations = saved.observations.map(o => {
        const original = originals.get(o.ref)!, m = effective.get(o.ref)!;
        const { anchor } = signatures(v, original, o);
        const linkEdit = active.get(m.anchor);
        const edit = active.get(anchor);
        let review = !!linkEdit?.reassigned ||
            (original.resolution.issueId !== null && original.resolution.issueId !== m.resolution.issueId);
        let fact = asFact(o);
        if (edit?.patch.target === 'fact' && edit.transcriptVer === v) {
            if (edit.issueContext === m.resolution.issueId && (!review || edit.editRev > (linkEdit?.editRev ?? 0))) {
                fact = edit.patch.value;
                applied.add(edit.cid);
                review = false;
            } else review = true;
        }
        const item = { ...o, ...fact, anchor, review };
        const { dedup } = signatures(v, m, item);
        ensure(!unique.has(dedup), 'conflict');
        unique.add(dedup);
        return { ...item, dedup };
    });
    return { mentions, observations, applied };
}

export function materialize(db: DatabaseSync, sid: number, saved: Saved, edits: Decision[], allowed: Set<string>) {
    const { mid, createdMs, transcriptVer: v } = saved;
    const data = project(saved, edits, allowed);
    const disposition = db.prepare('UPDATE correction SET disposition=? WHERE sid=? AND mid=? AND cid=?');
    for (const edit of edits) {
        const next = data.applied.has(edit.cid) ? 'applied' : 'pending';
        if (next !== edit.disposition) disposition.run(next, sid, mid, edit.cid);
    }
    const mention = db.prepare('INSERT INTO mention VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const observation = db.prepare('INSERT INTO observation VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const evidence = db.prepare('INSERT INTO evidence VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    data.mentions.forEach((m, i) => {
        const l = m.resolution;
        mention.run(sid, mid, m.ref, createdMs, m.anchor, m.spelling, m.locator.channel, m.role, JSON.stringify(m.locator),
            l.link, l.issueId, l.verifiedKey, l.checkedMs, l.method, JSON.stringify(saved.mentions[i].resolution));
    });
    let count = 0;
    data.observations.forEach((o, i) => {
        observation.run(sid, mid, o.oid, o.ref, o.anchor, o.dedup, o.kind, o.body, o.certainty, o.origin, o.category,
            o.state, o.episodeId, o.eventMs, o.eventBasis, spoken(o.evidence[0]), Number(o.review), JSON.stringify(asFact(saved.observations[i])));
        o.evidence.forEach((e, pos) => {
            evidence.run(sid, mid, o.oid, pos, spanHash(v, e), e.quote, e.segment, e.firstChar, e.endChar, e.audioId, e.startMs, e.endMs, e.audioStartMs);
            count++;
        });
    });
    for (const [table, expected] of [['mention', data.mentions.length], ['observation', data.observations.length], ['evidence', count]]) {
        ensure(db.prepare('SELECT count(*) n FROM ' + table + ' WHERE sid=? AND mid=?').get(sid, mid)?.n === expected, 'corrupt');
    }
    ensure(!db.prepare(`SELECT 1 FROM observation o LEFT JOIN evidence e USING(sid,mid,oid)
        WHERE o.sid=? AND o.mid=? GROUP BY o.oid HAVING count(e.pos)=0 OR max(e.pos)+1<>count(e.pos) LIMIT 1`).get(sid, mid), 'corrupt');
}

export const evidenceFields = `pos,span_hash spanHash,quote,segment,first_char firstChar,end_char endChar,
    audio_id audioId,start_ms startMs,end_ms endMs,audio_start_ms audioStartMs`;
export type Span = Evidence & { pos: number; spanHash: string };

export function fragments(rows: Span[], version: string): Observation['evidence'] {
    ensure(rows.length && rows.length <= 8, 'corrupt');
    return rows.map(({ pos, spanHash: hash, ...e }, i) => {
        ensure(i === pos && spanHash(version, e) === hash, 'corrupt');
        try { validateEvidence(e); } catch { throw new StorageError('corrupt'); }
        return e;
    }) as [Evidence, ...Evidence[]];
}

export function loadPacket(db: DatabaseSync, key: Key, meta: Omit<Saved, keyof Packet>, edits: Decision[]) {
    const mentions: Mention[] = [], observations: Observation[] = [];
    const links: Effective['mentions'][number][] = [];
    const facts: (Effective['observations'][number] & { dedup: string })[] = [];
    try {
        for (const row of db.prepare(`SELECT ref,spelling,role,locator,link,issue_id issueId,verified_key verifiedKey,
            checked_ms checkedMs,method,original_link,anchor FROM mention WHERE sid=? AND mid=? ORDER BY ref LIMIT 1001`).all(...key)) {
            const { ref, spelling, role, locator, original_link, anchor, ...link } = row;
            const m = { ref, spelling, role, locator: JSON.parse(String(locator)), resolution: JSON.parse(String(original_link)) } as Mention;
            mentions.push(m);
            links.push({ ...m, anchor: String(anchor), resolution: link as Link });
        }
        const spans = db.prepare('SELECT ' + evidenceFields + ' FROM evidence WHERE sid=? AND mid=? AND oid=? ORDER BY pos');
        for (const row of db.prepare(`SELECT oid,ref,origin,kind,body,certainty,category,state,episode_id episodeId,
            event_ms eventMs,event_basis eventBasis,spoken_ms,review,original_fact,anchor,dedup
            FROM observation WHERE sid=? AND mid=? ORDER BY oid LIMIT 1001`).all(...key)) {
            const { oid, ref, origin, spoken_ms, review, original_fact, anchor, dedup, ...fact } = row;
            const evidence = fragments(spans.all(...key, oid) as Span[], meta.transcriptVer);
            ensure(spoken(evidence[0]) === spoken_ms);
            const o: Observation = { ...JSON.parse(String(original_fact)), oid, ref, origin, evidence };
            observations.push(o);
            facts.push({ ...o, ...fact as Fact, anchor: String(anchor), dedup: String(dedup), review: !!review });
        }
        const packet = normalize({ mentions, observations }, meta.transcriptVer);
        ensure(digest('output', packet) === meta.outputHash);
        const original = { ...meta, ...packet };
        const expected = project(original, edits);
        ensure(isDeepStrictEqual(links, expected.mentions) && isDeepStrictEqual(facts, expected.observations));
        return { original, effective: { mentions: links, observations: facts.map(({ dedup, ...item }) => item) } };
    } catch { throw new StorageError('corrupt'); }
}
