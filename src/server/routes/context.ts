import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Controller } from '../../core/meetings/controller';
import type { Scheduler } from '../../core/scheduling/schedules';
import type { ZoomConnection } from '../../providers/meeting/zoom/connection';
import type { composeServices } from '../composition';
export interface RouteContext {
    path: string;
    req: IncomingMessage;
    res: ServerResponse;
    url: URL;
    publicUrl?: URL;
    body: () => Promise<any>;
    json: (status: number, data: unknown) => void;
    controller: Controller;
    zoom: ZoomConnection;
    options: {
        scheduler?: Scheduler;
        aiFetch?: typeof fetch;
        deepgramFetch?: typeof fetch;
    };
    imageProvider: () => string | undefined;
    ai: ReturnType<typeof composeServices>['ai'];
    llm: ReturnType<typeof composeServices>['llm'];
    llmUsage: ReturnType<typeof composeServices>['llmUsage'];
    compatibleModels: ReturnType<typeof composeServices>['compatibleModels'];
    deepgram: ReturnType<typeof composeServices>['deepgram'];
    localSTT: ReturnType<typeof composeServices>['localSTT'];
    sessionCards: ReturnType<typeof composeServices>['sessionCards'];
    transcriptions: ReturnType<typeof composeServices>['transcriptions'];
    overviews: ReturnType<typeof composeServices>['overviews'];
    plugins: ReturnType<typeof composeServices>['plugins'];
    automation: ReturnType<typeof composeServices>['automation'];
    cleanup: ReturnType<typeof composeServices>['cleanup'];
    deleteMeeting: ReturnType<typeof composeServices>['deleteMeeting'];
    measureStorage: ReturnType<typeof composeServices>['measureStorage'];
    storageSettings: ReturnType<typeof composeServices>['storageSettings'];
    summaries: ReturnType<typeof composeServices>['summaries'];
}
