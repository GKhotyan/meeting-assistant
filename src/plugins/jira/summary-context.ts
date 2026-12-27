import type { ContextFragment } from '../../plugin-sdk';
import type { AdditionalSnapshot } from './additional';
import type { Issue } from './meeting-issues';

type Fragment = Omit<ContextFragment, 'pluginId'>;
const contextBudget = 10 * 1024;
const fragmentBudget = 8 * 1024;
const size = (fragment: Fragment) => Buffer.byteLength(JSON.stringify({ pluginId: 'jira', ...fragment }));

function descriptionDraft(issue: Issue) {
    const text = issue.description;
    function fragment(description: string, truncated: boolean): Fragment {
        return {
            source: 'Jira Cloud',
            kind: 'jira-issues',
            finalOnly: true,
                links: [issue.url],
            content: JSON.stringify({
                key: issue.key, title: issue.summary, status: issue.status, description,
                ...(truncated && { descriptionTruncated: true }),
            }),
        };
    }

    // Reserve room for the marker before allocating the encoded description bytes.
    const base = size(fragment('', !!text || issue.descriptionTruncated === true));
    const cost = Math.min(fragmentBudget - base, size(fragment(text, true)) - size(fragment('', true)));
    return {
        base,
        cost: Math.max(0, cost),
        allowance: 0,
        finish(allowance: number) {
            const full = fragment(text, issue.descriptionTruncated === true);
            if (size(full) <= base + allowance) return full;
            let lo = 0, hi = text.length;
            while (lo < hi) {
                const mid = Math.ceil((lo + hi) / 2);
                if (size(fragment(text.slice(0, mid), true)) <= base + allowance) lo = mid;
                else hi = mid - 1;
            }
            const prefix = text.slice(0, lo).replace(/[\uD800-\uDBFF]$/u, '');
            return fragment(prefix, true);
        },
    };
}

export function summaryFragments(issues: readonly Issue[]): Fragment[] {
    const byKey = new Map<string, Issue>();
    for (const issue of issues) {
        const previous = byKey.get(issue.key);
        if (!previous || issue.description.trim().length > previous.description.trim().length ||
            (issue.description === previous.description && previous.descriptionTruncated && !issue.descriptionTruncated)) {
            byKey.set(issue.key, issue);
        }
    }

    const drafts = [...byKey.values()].map(descriptionDraft);
    let remaining = Math.max(0, contextBudget - drafts.reduce((total, draft) => total + draft.base, 0));
    // Give each ticket a share, carrying any room left by shorter descriptions to the rest.
    const ordered = [...drafts].sort((a, b) => a.cost - b.cost);
    for (const [index, draft] of ordered.entries()) {
        draft.allowance = Math.min(draft.cost, Math.floor(remaining / (ordered.length - index)));
        remaining -= draft.allowance;
    }
    return drafts.map(draft => draft.finish(draft.allowance));
}

// Keep existing explicit sources first. The version and retrieval time travel with every
// independently admissible fragment, even when the model budget drops earlier fragments.
export function candidateFragments(saved: AdditionalSnapshot,
    explicit: Issue[]): Fragment[] {
    const known = new Set(explicit.map(issue => issue.key));
    const remaining = saved.issues.filter(item => !known.has(item.key));
    const overlap = saved.issues.filter(item => known.has(item.key)).map(item => item.key);
    const fragments: Fragment[] = [];
    let batch: object[] = [];
    const make = (): Fragment => ({
        source: 'Jira candidates · ' + saved.receivedAt, kind: 'jira-candidates', finalOnly: true,
        content: JSON.stringify({ version: saved.fingerprint, origin: saved.origin, mode: saved.mode, coverage: saved.status,
            total: saved.issues.length, ...(overlap.length && !fragments.length && { alsoListed: overlap }), candidates: batch }),
    });
    const allowance = Math.max(80, Math.min(1200, Math.floor(8500 / Math.max(remaining.length, 1)) - 120));
    for (const { key, summary, description, status, type, descriptionTruncated } of remaining) {
        const prefix = description.slice(0, allowance).replace(/[\uD800-\uDBFF]$/u, '');
        const item = { key, summary, status, type, description: prefix,
            ...(descriptionTruncated || prefix !== description ? { descriptionTruncated: true } : {}) };
        batch.push(item);
        if (size(make()) > fragmentBudget && batch.length > 1) {
            batch.pop();
            fragments.push(make());
            batch = [item];
        }
    }
    if (batch.length || overlap.length) fragments.push(make());
    return fragments;
}
