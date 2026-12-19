import { ProjectAnswerHistory } from '../../src/core/projects/answer-history';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ProjectOverviews } from '../../src/core/projects/overview';
import { AppError } from '../../src/core/meetings/types';
import type { LLMInput, LLMProvider } from '../../src/providers/llm/types';

const meetingId = 'c732d5a4-7353-4fd0-b54e-f264ffc61d7b';
const history = [{id: meetingId, meetingName: 'Daily', createdAt: '2026-11-30T06:40:00.000Z'}];
const range = {start:'2026-11-25T00:00:00.000Z', end:'2026-12-02T00:00:00.000Z',question:'What did the team work on?'};
const answer = {answer:'The team prepared the release and tested the new schedule.',meetingIds:[meetingId]};
function fixture(text: string, summary: string | undefined = 'The team prepared the release. Schedule testing is complete.', contextTokens = 128000, historyStore?: ProjectAnswerHistory) {
    const inputs: LLMInput[] = [];
    const provider: LLMProvider = {
        id:'fixture',name:'Fixture',availability:()=>({configured:true}),
        describe:()=>({contextTokens,outputTokens:4096,contextFallback:false,reasoningEfforts:['default']}),
        generate:async input=>{inputs.push(input);return {provider:'fixture',model:'fixture',text,usage:{inputTokens:1,outputTokens:1}};},
    };
    const service = new ProjectOverviews({savedText:()=>summary},
        {metadata:()=>({provider:'fixture',providers:{fixture:{model:'fixture',effort:'default'}}})},
        {get:()=>provider}, historyStore);
    const { formVersion } = service.form('project', history, range);
    return {service,inputs,formVersion};
}

test('project questions request JSON and accept a complete fenced answer with grounded citations', async () => {
    for (const text of [JSON.stringify(answer), '```json\n'+JSON.stringify(answer)+'\n```']) {
        const {service,inputs,formVersion} = fixture(text);
        assert.deepEqual(await service.generate('project',history,{...range,formVersion}),{...answer,included:1,total:1,meetings:[{id:meetingId,meetingName:'Daily'}]});
        assert.equal(inputs.length,1);
        assert.equal(inputs[0].responseFormat,'json');
        assert.equal(JSON.parse(inputs[0].messages[1].content).meetings[0].id,meetingId);
    }
});

test('questions distinguish JSON, structure and unsupported citations without automatic retries', async () => {
    for (const [text,message] of [
        ['not JSON',/invalid JSON/],
        ['Preface\n```json\n'+JSON.stringify(answer)+'\n```',/invalid JSON/],
        [JSON.stringify({answer:'Text'}),/structure/],
        [JSON.stringify({answer:' ',meetingIds:[]}),/structure/],
        [JSON.stringify({answer:'Text',meetingIds:[12]}),/structure/],
        [JSON.stringify({...answer,meetingIds:['unknown']}),/outside the selected/],
        ['```json\n'+JSON.stringify({...answer,meetingIds:['unknown']})+'\n```',/outside the selected/],
    ] as const) {
        const {service,inputs,formVersion}=fixture(text);
        await assert.rejects(service.generate('project',history,{...range,formVersion}),error=>error instanceof AppError && error.status===502 && message.test(error.message));
        assert.equal(inputs.length,1);
    }
});

test('each question is independent and only period-matching saved summaries enter its prompt', async () => {
    const {service,inputs,formVersion}=fixture(JSON.stringify(answer));
    const meetings=[...history,{...history[0],id:'earlier',createdAt:'2026-11-24T23:59:59.999Z'},{...history[0],id:'later',createdAt:range.end}];
    for (const question of ['Два предложения для внешнего статуса.','Какие блокеры сняты?']) {
        await service.generate('project',meetings,{...range,question,formVersion});
        const input=inputs.at(-1)!;
        assert.equal(input.messages.length,2,'no previous question or answer');
        assert.deepEqual(JSON.parse(input.messages[1].content),{question,meetings:[{id:meetingId,summary:'The team prepared the release. Schedule testing is complete.'}]});
        assert.match(input.messages[0].content,/language of the question/i);
        assert.match(input.messages[0].content,/insufficient|not enough/i);
    }
});

test('missing, empty, non-string and excessive questions fail before any model request', async () => {
    const {service,inputs,formVersion}=fixture(JSON.stringify(answer));
    for(const question of [undefined,null,12,'   ','a'.repeat(8001)]) {
        await assert.rejects(service.generate('project',history,{...range,formVersion,question}),error=>error instanceof AppError && error.status===400);
    }
    assert.equal(inputs.length,0);
});

test('encoded question bytes share the model input budget with summaries', async () => {
    const {service,inputs,formVersion}=fixture(JSON.stringify(answer),'Small summary',16000);
    await assert.rejects(service.generate('project',history,{...range,formVersion,question:'\\'.repeat(8000)}),error=>error instanceof AppError && error.status===413);
    assert.equal(inputs.length,0);
});

test('no summaries skip model generation; insufficient evidence may return an answer without citations', async () => {
    const empty=fixture(JSON.stringify(answer),'');
    assert.deepEqual(await empty.service.generate('project',history,{...range,formVersion:empty.formVersion}),{included:0,total:1,meetings:[],answer:'',meetingIds:[]});
    assert.equal(empty.inputs.length,0);
    const insufficient=fixture(JSON.stringify({answer:'В summary недостаточно данных о сроках.',meetingIds:[]}));
    assert.equal((await insufficient.service.generate('project',history,{...range,formVersion:insufficient.formVersion})).answer,'В summary недостаточно данных о сроках.');
});


test('only validated nonempty model answers enter history, and save failure retains the answer', async t => {
    const root=mkdtempSync(join(tmpdir(),'ma-answer-save-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
    const store=new ProjectAnswerHistory(root);
    const success=fixture(JSON.stringify(answer),'Saved summary',128000,store);
    const question='  Original question\nwith whitespace  ';
    const result=await success.service.generate('project',history,{...range,formVersion:success.formVersion,question});
    assert.ok('historyEntry' in result && result.historyEntry);
    assert.equal(result.historyEntry.question,question);
    assert.equal(result.historyEntry?.start,range.start);assert.equal(result.historyEntry?.end,range.end);
    assert.equal(store.list('project',1,10).total,1);
    const invalid=fixture('invalid model JSON','Saved summary',128000,store);
    await assert.rejects(invalid.service.generate('project',history,{...range,formVersion:invalid.formVersion}));
    const empty=fixture(JSON.stringify(answer),'',128000,store);
    await empty.service.generate('project',history,{...range,formVersion:empty.formVersion});
    assert.equal(store.list('project',1,10).total,1);
    store.save=()=>{throw Error('private filesystem or credential detail');};
    const fallback=await success.service.generate('project',history,{...range,formVersion:success.formVersion});
    assert.ok('unsavedEntry' in fallback && fallback.unsavedEntry);
    assert.equal(fallback.answer,answer.answer);assert.equal(fallback.unsavedEntry?.answer,answer.answer);
    assert.match(fallback.historyWarning!,/could not be saved/);
    assert(!fallback.historyWarning!.includes('private'));
    assert.equal(store.list('project',1,10).total,1);
});
