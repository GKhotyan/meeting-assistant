import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, symlinkSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProjectAnswerHistory } from '../../src/core/projects/answer-history';
import { AppError } from '../../src/core/meetings/types';

const snapshot = {
    question:'What shipped?', answer:'Access checks shipped.', createdAt:'2026-12-01T10:00:00.000Z',
    start:'2026-11-25T00:00:00.000Z', end:'2026-12-02T00:00:00.000Z',
    included:1,total:2,meetingIds:['meeting-a'],meetings:[{id:'meeting-a',meetingName:'Release'}],
};
test('answer history paginates newest first and survives recreation with frozen snapshots', t => {
    const root=mkdtempSync(join(tmpdir(),'ma-answer-history-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
    const store=new ProjectAnswerHistory(root);
    assert.deepEqual(store.list('project-a',1,10),{entries:[],page:1,total:0});
    const first=store.save('project-a',snapshot), second=store.save('project-a',{...snapshot,question:'Any blockers?',answer:'No confirmed blocker.'});
    assert.equal(statSync(join(root,'project-answer-history','project-a',first.id+'.json')).mode&0o777,0o600);
    const restarted=new ProjectAnswerHistory(root), page=restarted.list('project-a',1,1);
    assert.equal(page.total,2);assert.equal(page.entries[0].id,second.id);
    assert.equal('answer' in page.entries[0],false,'list contains metadata only');
    assert.equal(restarted.list('project-a',2,1).entries[0].id,first.id);
    assert.deepEqual(restarted.get('project-a',first.id),first);
    const detached=restarted.get('project-a',first.id);detached.meetings[0].meetingName='Changed';
    assert.equal(restarted.get('project-a',first.id).meetings[0].meetingName,'Release');
    assert.throws(()=>restarted.get('project-b',first.id),e=>e instanceof AppError&&e.status===404);
    assert.throws(()=>restarted.delete('project-b',first.id),e=>e instanceof AppError&&e.status===404);
    restarted.delete('project-a',second.id);
    assert.equal(new ProjectAnswerHistory(root).list('project-a',1,10).total,1);
    assert.deepEqual(restarted.get('project-a',first.id),first);
});
test('history rejects unsafe paths, symlinks and damaged records without resetting them', t => {
    const root=mkdtempSync(join(tmpdir(),'ma-answer-history-safe-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
    const store=new ProjectAnswerHistory(root), entry=store.save('project-a',snapshot);
    assert.throws(()=>store.list('../outside',1,10));
    assert.throws(()=>store.get('project-a','../projects'));
    const file=join(root,'project-answer-history','project-a',entry.id+'.json');
    writeFileSync(file,'broken');assert.throws(()=>store.get('project-a',entry.id),e=>e instanceof AppError&&e.status===409);
    assert.throws(()=>store.list('project-a',1,10));assert.equal(readdirSync(join(root,'project-answer-history','project-a')).length,1);
    const outside=join(root,'outside');mkdirSync(outside);symlinkSync(outside,join(root,'project-answer-history','project-b'));
    assert.throws(()=>store.save('project-b',snapshot));assert.deepEqual(readdirSync(outside),[]);
    rmSync(file);symlinkSync(join(root,'projects.json'),file);writeFileSync(join(root,'projects.json'),'private');
    assert.throws(()=>store.get('project-a',entry.id));
    assert.throws(()=>store.delete('project-a',entry.id));
});
