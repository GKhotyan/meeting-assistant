import { randomUUID } from 'node:crypto';
import { llmForm } from '../core/summary/destination';
import { untilCancelled, type WorkLifecycle } from '../core/work-lifecycle';
import type { AISettings } from '../infrastructure/settings/ai';
import type { Access, Failure, Input, InsightsStore, MeetingKey, Processing, Reply, ResultMeta } from '../infrastructure/storage/issue-insights/contracts';
import { codeOf, ensure, StorageError } from '../infrastructure/storage/issue-insights/errors';
import { digest, inputHash } from '../infrastructure/storage/issue-insights/validation';
import type { LLMUsage } from '../infrastructure/storage/llm-usage';
import type { MeetingContext } from '../plugins/issue-insights/context';
import { promptVersion, schemaVersion, systemPrompt } from '../plugins/issue-insights/prompt';
import { prepareRequest, requestVersion } from '../plugins/issue-insights/request';
import { ProviderError } from '../providers/errors';
import type { LLMProviders, ReportedUsage } from '../providers/llm/types';
import { observationPacket } from './issue-insights-packet';

export type AnalysisServices = { ai: AISettings; llm: LLMProviders; usage: LLMUsage };
type Options = AnalysisServices & {
    work: WorkLifecycle;
    context(p: MeetingKey): MeetingContext;
    check(p: MeetingKey, c: MeetingContext): string;
    run<T>(mid: string, fn: (s: InsightsStore) => Reply<T>): Reply<T>;
};
type Selection = { provider: string; model?: string; effort?: string };
type Preview = MeetingKey & { selection?: Selection; force?: boolean };
type Start = Preview & { formVersion: string };
type Outcome = Parameters<LLMUsage['recordInsights']>[3]['outcome'];
type Result = { action: 'reuse' | 'inserted' | 'replaced' | 'existing'; saved: ResultMeta };

export function createAnalysis({ ai, llm, usage, work, context, check, run }: Options) {
    let generation = 0;
    const running = new Map<string, AbortController>();
    const writes = new Map<string, (a: Access, mid: string) => { ids: string[]; input: Input }>();

    function target(selection?: Selection) {
        const settings = ai.metadata();
        const id = selection?.provider ?? settings.provider;
        const prefs = settings.providers[id];
        ensure(prefs?.configured, 'missing');
        const provider = llm.get(id);
        const model = selection?.model ?? prefs.model;
        const effort = selection?.effort ?? (selection?.model ? 'default' : prefs.effort);
        const bound = provider.destination?.model;
        ensure(provider.destination && (bound !== undefined ? bound === model :
            typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)));
        const policy = (() => {
            try { return provider.describe(model, effort); }
            catch { throw new StorageError('invalid'); }
        })();
        ensure(policy.reasoningEfforts.includes(effort));
        const apiKey = ai.key(id) || undefined;
        const format = provider.supportsJsonOutput?.(model) ? 'json' as const : undefined;
        return { provider, model, apiKey, effort, policy, format };
    }

    function plan(p: Preview, previous: Processing) {
        const { mid, access, force = false } = p;
        ensure(typeof force === 'boolean');
        const c = context(p);
        const selected = target(p.selection);
        const { provider, model, effort, policy, format } = selected;
        const request = prepareRequest(c, policy);
        const ids = [...request.candidates.values()].map(i => i.candidateIds);
        const frames = new Set([...request.candidates.values()].flatMap(i => i.displayRefs));
        const input: Input = {
            transcriptVer: c.versions.transcript, sourcesHash: check(p, c), coverage: 'complete',
            profile: {
                extractor: requestVersion + ':' + provider.id, model,
                destinationHash: digest('destination', provider.id, provider.destination!.endpoint),
                paramsHash: digest('parameters', c.versions.algorithm, schemaVersion, effort, format, policy.outputTokens,
                    request.messages[1].content, ids, c.displays.filter(d => frames.has(d.ref))
                        .map(d => [d.issueKey, d.startMs, d.endMs])),
                promptHash: digest('prompt', promptVersion, systemPrompt),
            },
        };
        const fingerprint = inputHash(access.scope, mid, c.createdMs, input);
        const reusable = previous.saved?.inputHash === fingerprint;
        const guard = { expectedRev: previous.rev, expectedEdit: previous.editRev };
        const form = (t: typeof selected) => llmForm(t.provider, t.model, t.effort, t.apiKey,
            ['issue-insights', generation, mid, access, c.versions.fingerprint, input, guard, force, t.policy, t.format]);
        const reviewed = form(selected);
        function verify() {
            check(p, c);
            try { ensure(form(target(p.selection)).formVersion === reviewed.formVersion, 'stale'); }
            catch { throw new StorageError('stale'); }
        }
        const preview = {
            ...reviewed, mid, force, reusable, previous, ...request.info, contextFallback: policy.contextFallback, efforts: policy.reasoningEfforts,
            coverage: request.info.state === 'ready' ? input.coverage : 'none' as const,
            transcript: c.segments.length ? 'segments' : 'text', originalSegments: c.segments.length,
        };
        return { preview, verify, guard, c, selected, request, input };
    }

    function copy<T extends Preview>(p: T) {
        const { signal, ...data } = p;
        return { ...structuredClone(data), signal };
    }
    function key({ access, mid, signal }: Preview) { return { access, mid, signal }; }

    function previewAnalysis(args: Preview): Reply<ReturnType<typeof plan>['preview']> {
        return run(args.mid, async store => {
            const p = copy(args);
            const state = await store.getProcessingState(key(p));
            if (!state.ok) return state;
            return { ok: true, value: plan(p, state.value).preview };
        });
    }

    async function execute(store: InsightsStore, p: Start, admitted?: () => void): Reply<Result> {
        const { access, mid, signal, formVersion, force = false } = p;
        ensure(!signal.aborted, 'cancelled');
        ensure(typeof formVersion === 'string' && formVersion.length === 64, 'stale');
        const state = await store.getProcessingState(key(p));
        if (!state.ok) return state;
        const { preview, verify, guard, c, selected, request, input } = plan(p, state.value);
        ensure(formVersion === preview.formVersion, 'stale');
        ensure(preview.state === 'ready', preview.state === 'over-budget' ? 'too-large' : 'missing');
        if (preview.reusable && !force) return { ok: true, value: { action: 'reuse', saved: state.value.saved! } };
        const run = randomUUID();
        const { provider, model, apiKey, effort, format } = selected;
        const meetingIds = [...request.candidates.values()].flatMap(i => i.additional ? [i.additional.id] :
            i.jira.flatMap(detail => detail.identity && i.candidateIds.includes(detail.identity.id) ? [detail.identity.id] : []));
        writes.set(run, (a, id) => {
            ensure(mid === id && a.ticket === access.ticket, 'denied');
            verify();
            return { ids: meetingIds, input };
        });
        let started = false, sent: number | undefined, durationMs: number | undefined;
        let reported: ReportedUsage = {}, outcome: Outcome = 'failed';
        try {
            const begin = await store.beginAttempt({ ...key(p), ...guard, input, run, force, createdMs: c.createdMs });
            if (!begin.ok) return begin;
            ensure(begin.value.action === 'started', 'conflict');
            started = true;
            admitted?.();
            const response = await untilCancelled(provider.generate({
                model, effort, apiKey, signal, responseFormat: format, messages: request.messages,
                beforeRequest() {
                    verify();
                    ensure(!signal.aborted, 'cancelled');
                    sent = performance.now();
                },
                onUsage(value) { reported = value; },
            }), signal);
            ensure(sent !== undefined, 'invalid');
            durationMs = Math.round(performance.now() - sent);
            verify();
            ensure(response.provider === provider.id && response.model === model);
            const packet = observationPacket(response.text, c, request, access.checkedMs);
            const result = await store.saveMeetingResult({ ...key(p), ...guard, input, run, packet,
                expectedRev: begin.value.rev, expectedPreviousRun: state.value.saved?.run ?? null });
            if (!result.ok) throw new StorageError(result.code);
            outcome = 'succeeded';
            return result;
        } catch (e) {
            if (sent !== undefined) durationMs ??= Math.round(performance.now() - sent);
            const failure = e instanceof ProviderError ? e : undefined;
            const timeout = failure?.code === 'timeout' || [408, 504].includes(failure?.upstreamStatus ?? 0);
            const uncertain = failure?.outcomeUnknown || (failure?.upstreamStatus ?? 0) >= 500;
            const code = signal.aborted ? 'cancelled' : timeout || uncertain ? 'uncertain' : codeOf(e);
            outcome = code === 'cancelled' ? 'cancelled' : timeout ? 'timeout' :
                code === 'uncertain' ? 'uncertain' : code === 'invalid' ? 'invalid' : 'failed';
            const error: Failure = outcome === 'timeout' ? 'timeout' : failure ? 'unknown' :
                code === 'invalid' || code === 'denied' || code === 'space' || code === 'stale' || code === 'io' ? code : 'unknown';
            if (started) await store.finishUnsuccessful({ scope: access.scope, mid, run, error,
                status: signal.aborted ? 'cancelled' : 'failed' });
            return { ok: false, code };
        } finally {
            writes.delete(run);
            if (sent !== undefined) usage.recordInsights(provider.id, provider.name, model, {
                ...reported, durationMs: durationMs ?? Math.round(performance.now() - sent), outcome,
            });
        }
    }

    function startAnalysis(args: Start, admitted?: () => void): Reply<Result> {
        return run(args.mid, async store => {
            const p = copy(args);
            ensure(!running.has(p.mid), 'busy');
            const cancel = new AbortController();
            p.signal = AbortSignal.any([p.signal, cancel.signal, work.stopping, work.cancellation]);
            running.set(p.mid, cancel);
            try { return await work.track(execute(store, p, admitted)); }
            finally { running.delete(p.mid); }
        });
    }

    return {
        api: { previewAnalysis, startAnalysis },
        analysisWrite: (a: Access, mid: string, run: string) => writes.get(run)?.(a, mid),
        cancel() {
            generation++;
            for (const job of running.values()) job.abort();
        },
    };
}
