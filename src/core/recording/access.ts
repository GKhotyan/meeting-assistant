import { realpathSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { openRegularFile } from '../read-file';
import type { MeetingReader } from '../meetings/types';
import { AppError } from '../meetings/types';
/** Open only a finalized manifest file; caller owns the descriptor. */
export function openReadyFile(controller: MeetingReader, sessionId: string, fileId: string) {
    const file = controller.getSession(sessionId)?.files.find(file => file.id === fileId && file.status === 'ready');
    if (!file || basename(file.name) !== file.name || file.name.includes('\\'))
        throw new AppError(404, 'File not found');
    try {
        const directory = realpathSync(controller.getSessionDirectory(sessionId));
        const path = join(directory, file.name);
        if (!realpathSync(path).startsWith(directory + sep))
            throw Error();
        return { ...openRegularFile(path), file };
    }
    catch {
        throw new AppError(404, 'File not found');
    }
}
