import { createHash } from 'node:crypto';
import { PluginRouteConflict, type PluginContext, type PluginRoute } from '../../plugin-sdk';

interface SavedModel {
    id: string;
    model: string;
    connectionRevision?: string;
}

const storageKey = 'model-settings';
const fingerprint = ({ id, model, connectionRevision }: SavedModel) =>
    createHash('sha256').update(JSON.stringify([id, model, connectionRevision])).digest('hex');

function readModelSelection(input: unknown) {
    const value = input as { provider?: unknown; selection?: unknown } | undefined;
    if (!value || typeof value.provider !== 'string' || typeof value.selection !== 'string' ||
        !/^[a-f0-9]{64}$/.test(value.selection) || Object.keys(value).length !== 2)
        throw new PluginRouteConflict('Choose an image-capable model in AI Screen Analysis settings.');
    return { provider: value.provider, selection: value.selection };
}

export function modelSettings(context: { storage: Pick<PluginContext['storage'], 'read'>; imageAnalysis?: PluginContext['imageAnalysis'] }) {
    const saved = context.storage.read(storageKey) as SavedModel | undefined;
    if (saved !== undefined && (!saved || typeof saved.id !== 'string' || typeof saved.model !== 'string' ||
        (saved.connectionRevision !== undefined && typeof saved.connectionRevision !== 'string')))
        throw new PluginRouteConflict('AI Screen Analysis: Invalid configuration in plugins/ai-screen-analysis/model-settings.json. Restore a known-good copy from backup.');
    const models = context.imageAnalysis?.models(saved) ?? [];
    const configuredModel = models.find(model => model.id === saved?.id && model.model === saved.model &&
        model.connectionRevision === saved.connectionRevision) ?? null;
    return { models, configuredModel, savedModel: saved ?? null };
}

function publicSettings({ models, configuredModel, savedModel }: ReturnType<typeof modelSettings>) {
    const publicModel = ({ id, name, model, endpoint, selection }: typeof models[number]) => ({ id, name, model, endpoint, selection });
    return {
        models: models.map(publicModel),
        configuredModel: configuredModel && publicModel(configuredModel),
        savedModel: savedModel && { id: savedModel.id, model: savedModel.model },
    };
}

function saveModel(context: PluginContext, input: unknown) {
    const choice = readModelSelection(input);
    const { models } = modelSettings(context);
    const configuredModel = models.find(model => model.id === choice.provider && model.selection === choice.selection);
    if (!configuredModel) throw new PluginRouteConflict('This model is unavailable or has changed. Refresh the settings and choose a model again.');
    const { id, model, connectionRevision } = configuredModel;
    const savedModel: SavedModel = { id, model, connectionRevision };
    context.storage.write(storageKey, savedModel);
    return publicSettings({ models, configuredModel, savedModel });
}

export function meetingModels(context: PluginContext) {
    try {
        const settings = modelSettings(context);
        const { models, configuredModel } = publicSettings(settings);
        return { models, configuredModel, modelFingerprint: settings.configuredModel ? fingerprint(settings.configuredModel) : undefined };
    } catch {
        // Saved results remain available if AI settings cannot be read.
        return { models: [], configuredModel: null };
    }
}

export function configuredRunModel(context: PluginContext, input: unknown) {
    return prepareConfiguredModel(context, readModelSelection(input));
}

export function configuredAutomationModel(context: PluginContext) {
    return prepareConfiguredModel(context);
}

function prepareConfiguredModel(context: PluginContext, choice?: ReturnType<typeof readModelSelection>) {
    const { configuredModel } = modelSettings(context);
    if (!configuredModel)
        throw new PluginRouteConflict('Save an available image-capable model in AI Screen Analysis settings first.');
    if (choice && (configuredModel.id !== choice.provider || configuredModel.selection !== choice.selection))
        throw new PluginRouteConflict('The configured analysis model or credentials have changed. Refresh status and review the destination.');
    const model = context.imageAnalysis?.prepare(configuredModel.id, configuredModel.selection, configuredModel.model);
    if (!model)
        throw new PluginRouteConflict('The configured analysis model is unavailable. Check AI Screen Analysis settings.');
    return { model, modelFingerprint: fingerprint(configuredModel), selection: configuredModel.selection };
}

export const modelSettingsRoutes: readonly PluginRoute[] = [
    { path: 'model', scope: 'settings', method: 'GET', handle: context => publicSettings(modelSettings(context)) },
    { path: 'model', scope: 'settings', method: 'PUT', handle: saveModel },
];
