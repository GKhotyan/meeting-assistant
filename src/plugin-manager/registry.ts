import type { Plugin } from '../plugin-sdk';
import { PLUGIN_API_VERSION, pluginIdPattern } from '../plugin-sdk';
export class PluginRegistry {
    readonly entries = new Map<string, Plugin>();
    constructor(plugins: Plugin[]) {
        const fields = new Set(['id', 'name', 'version', 'description', 'enabledByDefault', 'pluginApiVersion', 'capabilities', 'uiContributions', 'dependencies']);
        for (const plugin of plugins) {
            const manifest = plugin.manifest;
            if (!manifest || Object.keys(manifest).some(key => !fields.has(key)) ||
                !pluginIdPattern.test(manifest.id) || manifest.id.length > 80 || manifest.pluginApiVersion !== PLUGIN_API_VERSION ||
                ![manifest.name, manifest.version, manifest.description].every(value => typeof value === 'string' && value.trim() && value.length <= 2048) ||
                typeof manifest.enabledByDefault !== 'boolean' || !Array.isArray(manifest.capabilities) || !manifest.capabilities.every(value => typeof value === 'string') ||
                !Array.isArray(manifest.uiContributions))
                throw Error('Invalid plugin manifest');
            if (this.entries.has(manifest.id))
                throw Error('Duplicate plugin ID: ' + manifest.id);
            if (manifest.dependencies?.length)
                throw Error('Plugin dependencies are not supported yet');
            const steps = new Set<string>();
            const runnable = plugin.automationSteps ?? [];
            for (const step of [...runnable, ...(plugin.plannedAutomationSteps ?? [])]) {
                if (manifest.id === 'core' || !pluginIdPattern.test(step.id) || step.id.length > 80 ||
                    typeof step.title !== 'string' || !step.title.trim() || step.title.length > 120 ||
                    steps.has(step.id) || 'planned' in step ||
                    (step.choices && (!step.choices.length || new Set(step.choices.map(choice => choice.id)).size !== step.choices.length ||
                        step.choices.some(choice => !pluginIdPattern.test(choice.id) || choice.id.length > 80 ||
                            typeof choice.title !== 'string' || !choice.title.trim() || choice.title.length > 120))))
                    throw Error('Invalid plugin automation step');
                steps.add(step.id);
            }
            for (const step of runnable) {
                if (typeof step.run !== 'function' ||
                    (step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 1 || step.timeoutMs > 3605000)))
                    throw Error('Invalid plugin automation step');
            }
            const routes = new Map<string, { scope: string; methods: Set<string> }>();
            for (const route of plugin.routes ?? []) {
                const scope = route.scope ?? 'meeting', method = route.method ?? 'GET';
                const existing = routes.get(route.path);
                if (!/^[a-z][a-z0-9-]*$/.test(route.path) || route.path === 'enabled' || typeof route.handle !== 'function' ||
                    !['meeting', 'settings'].includes(scope) ||
                    (!['GET', 'POST'].includes(method) && !(scope === 'settings' && method === 'PUT')) ||
                    ('acceptsInput' in route && route.acceptsInput !== undefined &&
                        (scope !== 'meeting' || method !== 'POST' || route.acceptsInput !== true)) ||
                    (existing && (existing.scope !== scope || existing.methods.has(method))) ||
                    (route.timeoutMs !== undefined && (!Number.isInteger(route.timeoutMs) || route.timeoutMs < 1 || route.timeoutMs > 30000)))
                    throw Error('Invalid plugin route');
                const entry = existing ?? { scope, methods: new Set<string>() };
                entry.methods.add(method);
                routes.set(route.path, entry);
            }
            const contributions = new Set<string>();
            for (const contribution of manifest.uiContributions) {
                if (!['meeting-tab', 'settings'].includes(contribution.type) || !pluginIdPattern.test(contribution.id) ||
                    contribution.id.length > 80 || !contribution.title || contributions.has(contribution.id) ||
                    (contribution.type === 'meeting-tab' &&
                        ((contribution.automationStep !== undefined && !steps.has(contribution.automationStep)) ||
                         (contribution.requiresRecordingFile !== undefined && contribution.requiresRecordingFile !== 'screenshot') ||
                         (contribution.showWhenUnavailable !== undefined &&
                            (contribution.showWhenUnavailable !== true || contribution.requiresMeetingData !== true)) ||
                         (contribution.requiresMeetingData !== undefined &&
                            (contribution.requiresMeetingData !== true || typeof plugin.meetingTabAvailable !== 'function')))))
                    throw Error('Invalid UI contribution');
                contributions.add(contribution.id);
            }
            this.entries.set(manifest.id, plugin);
        }
    }
}
