import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Plugin, PluginContext } from '../../src/plugin-sdk';
import { PluginManager } from '../../src/plugin-manager/manager';
import { Automation, validateAutomation } from '../../src/core/automation/workflow';

test('a newly enabled plugin offers a step without changing the saved workflow', async t => {
    const root = mkdtempSync(join(tmpdir(), 'automation-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const calls: string[] = [];
    const plugin: Plugin = {
        manifest: { id: 'later', name: 'Later', description: 'An optional step', version: '1', pluginApiVersion: 1,
            enabledByDefault: false, capabilities: [], uiContributions: [] },
        automationSteps: [{
            id: 'analyze', title: 'Analyze', choices: [{ id: 'daily', title: 'Daily' }, { id: 'grooming', title: 'Grooming' }],
            async run(_, __, choice) { calls.push(choice!); return []; },
        }],
        plannedAutomationSteps: [{ id: 'preview', title: 'Preview future step' }],
    };
    const plugins = new PluginManager(root, [plugin], () => ({
        meetings: { get: () => ({}) },
    } as PluginContext));
    t.after(() => plugins.close());
    await plugins.start();
    assert.deepEqual(plugins.automationCatalog(), []);
    const config = { enabled: true, steps: [{ id: 'core:deepgram' }] };
    const core = { id: 'core:deepgram', title: 'Deepgram' };
    const workflow = new Automation(() => [core, ...plugins.automationCatalog()],
        async (step, id, context, signal) => step.id === core.id
            ? (calls.push(step.id), [])
            : plugins.runAutomationStep(step.id, id, step.choice, signal), id => {
            const directory = join(root, id);
            mkdirSync(directory, { recursive: true });
            return directory;
        });

    await plugins.setEnabled('later', true);
    assert.deepEqual(workflow.catalog().map(step => step.id), ['core:deepgram', 'later:analyze', 'later:preview']);
    assert.deepEqual(workflow.catalog().at(-1), { id: 'later:preview', title: 'Preview future step', planned: true });
    const planned = { enabled: true, steps: [{ id: 'later:preview' }] };
    assert.throws(() => validateAutomation(planned, workflow.catalog()), /unavailable/i);
    await assert.rejects(plugins.runAutomationStep('later:preview', 'planned', undefined, AbortSignal.timeout(1000)), /unavailable/i);
    await workflow.run('planned', planned);
    assert.equal(workflow.status('planned')?.status, 'failed');
    await workflow.run('off', { ...config, enabled: false });
    assert.equal(workflow.status('off'), undefined);
    assert.deepEqual(calls, []);
    await workflow.run('first', config);
    assert.deepEqual(calls, ['core:deepgram']);
    const edited = { enabled: true, steps: [...config.steps, { id: 'later:analyze', choice: 'grooming' }] };
    assert.deepEqual(validateAutomation(edited, workflow.catalog()), edited);
    await workflow.run('second', edited);
    assert.deepEqual(calls, ['core:deepgram', 'core:deepgram', 'grooming']);

    await plugins.setEnabled('later', false);
    assert.deepEqual(workflow.catalog(), [core]);
    assert.deepEqual(validateAutomation(edited, workflow.catalog(), edited), edited);
    assert.throws(() => validateAutomation(edited, workflow.catalog(), config), /unavailable/i);
    await workflow.run('third', edited);
    assert.equal(workflow.status('third')?.status, 'failed');
    assert.equal(workflow.status('third')?.currentStep, 'later:analyze');
    assert.deepEqual(calls, ['core:deepgram', 'core:deepgram', 'grooming', 'core:deepgram']);
    await assert.rejects(plugins.runAutomationStep('later:analyze', 'third', 'grooming', new AbortController().signal), /disabled/i);
});

test('serial steps wait, pass attributed context, and claim each recording once', async t => {
    const root = mkdtempSync(join(tmpdir(), 'automation-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const steps = [{ id: 'mock:first', title: 'First' }, { id: 'core:summary', title: 'Summary' }];
    const fragments = [{ pluginId: 'mock', source: 'Test source', content: 'Test data' }];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const calls: string[] = [];
    const workflow = new Automation(() => steps, async (step, _, context) => {
        calls.push(step.id);
        if (step.id === steps[0].id) { await pending; return fragments; }
        assert.deepEqual(context, fragments);
        return [];
    }, () => root);
    const config = { enabled: true, steps: steps.map(({ id }) => ({ id })) };
    const run = workflow.run('meeting', config);
    await workflow.run('meeting', config);
    assert.deepEqual(calls, ['mock:first']);
    release();
    await run;
    await workflow.run('meeting', config);
    assert.deepEqual(calls, ['mock:first', 'core:summary']);
    assert.equal(workflow.status('meeting')?.status, 'completed');
    assert.deepEqual(workflow.status('meeting')?.plannedSteps, ['mock:first', 'core:summary']);

    writeFileSync(join(root, 'automation.json'), JSON.stringify({ status: 'running', currentStep: 'core:summary', completed: [] }));
    const restarted = new Automation(() => steps, async () => assert.fail('must not replay'), () => root);
    assert.equal(restarted.status('meeting')?.status, 'interrupted');
    assert.equal(restarted.status('meeting')?.plannedSteps, undefined);
    await restarted.run('meeting', config);
});

test('overlapping recordings wait for the preceding workflow', async t => {
    const root = mkdtempSync(join(tmpdir(), 'automation-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const calls: string[] = [];
    const step = { id: 'core:summary', title: 'Summary' };
    const workflow = new Automation(() => [step], async (_, id) => {
        calls.push(id);
        if (id === 'first') await pending;
        return [];
    }, id => {
        const directory = join(root, id);
        mkdirSync(directory, { recursive: true });
        return directory;
    });
    const config = { enabled: true, steps: [{ id: step.id }] };
    const first = workflow.run('first', config);
    const second = workflow.run('second', config);
    try {
        assert.deepEqual(calls, ['first']);
        assert.equal(workflow.status('second')?.status, 'queued');
        assert.deepEqual(workflow.status('second')?.plannedSteps, ['core:summary']);
    } finally {
        release();
        await Promise.all([first, second]);
    }
    assert.deepEqual(calls, ['first', 'second']);
    assert.equal(workflow.status('second')?.status, 'completed');
});
