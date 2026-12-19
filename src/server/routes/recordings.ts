import { recordingUsage } from '../../core/recording/usage';
import { AppError } from '../../core/meetings/types';
import { openReadyFile } from '../../core/recording/access';
import { closeSync, createReadStream } from 'node:fs';
import type { RouteContext } from './context';
export async function recordingsRoutes(context: RouteContext): Promise<boolean> {
    const { path, req, res, url, controller, json } = context;
    if (path === '/api/recording-space' && req.method === 'GET') {
        json(200, controller.recordingCapacity());
        return true;
    }
    const usage = /^\/api\/sessions\/([a-zA-Z0-9-]+)\/storage$/.exec(path);
    if (usage && req.method === 'GET') {
        const session = controller.getRecordedSession(usage[1]);
        if (!session) throw new AppError(404, 'Session not found');
        const directory = controller.getSessionDirectory(session.id);
        const snapshot = await recordingUsage(directory, session.files).catch(() => {
            throw new AppError(503, 'Could not read recording storage. Check disk and folder permissions.');
        });
        json(200, snapshot);
        return true;
    }
    const download = path.match(/^\/api\/sessions\/([a-zA-Z0-9-]+)\/files\/([a-zA-Z0-9-]+)$/);
    if (download && req.method === "GET") {
        const [_, sid, fid] = download;
        const opened = openReadyFile(controller, sid, fid);
        const { fd, file, size } = opened;
        let start = 0, end = size - 1;
        let partial = false;
        if (req.headers.range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
            let valid = !!match && !!(match[1] || match[2]);
            if (match && valid) {
                if (!match[1]) {
                    start = Math.max(0, size - Number(match[2]));
                    valid = Number(match[2]) > 0;
                }
                else {
                    start = Number(match[1]);
                    if (match[2])
                        end = Math.min(Number(match[2]), size - 1);
                }
                valid = valid && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && start < size;
            }
            if (!valid) {
                closeSync(fd);
                res.writeHead(416, { "Content-Range": "bytes */" + size });
                res.end();
                return true;
            }
            partial = true;
        }
        res.writeHead(partial ? 206 : 200, {
            "Content-Type": file.kind === "audio" ? "audio/webm" : file.kind === "screenshot" ? "image/jpeg" : "video/mp4",
            "Content-Length": partial ? end - start + 1 : size,
            "Accept-Ranges": "bytes",
            ...(partial ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
            "Content-Disposition": `${url.searchParams.get("play") === "1" ? "inline" : "attachment"}; filename="${sid}-${file.name.replace(/["\r\n]/g, "_")}"`,
        });
        const stream = createReadStream("", { fd, autoClose: true, ...(partial ? { start, end } : {}) });
        stream.on("error", () => res.destroy());
        res.on("close", () => stream.destroy());
        stream.pipe(res);
        return true;
    }
    return false;
}
