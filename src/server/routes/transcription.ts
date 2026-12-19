import { AppError } from '../../core/meetings/types';
import type { RouteContext } from './context';
export async function transcriptionRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, body, json, transcriptions, summaries } = context;
    const transcription = path.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/transcription$/);
    if (transcription) {
        if (req.method === "GET")
            json(200, transcriptions.form(transcription[1], context.controller.readOnly ? [] : ['deepgram', ...Object.keys(context.localSTT)]));
        else if (req.method === "POST") {
            const value = await body();
            if (context.automation.isRunning(transcription[1]))
                throw new AppError(409, "Wait for automation to finish before transcribing this meeting.");
            if (summaries.isRunning(transcription[1]))
                throw new AppError(409, "Wait for summary generation to finish before transcribing this meeting again.");
            json(202, transcriptions.details(transcriptions.start(transcription[1], value)));
        }
        else
            throw new AppError(405, "Method not allowed");
        return true;
    }
    return false;
}
