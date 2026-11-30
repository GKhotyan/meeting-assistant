import { AppError } from '../meetings/types';
/** UTF-8 byte count is a conservative token bound for these byte-level tokenizers.
 * Preserve all input, including whitespace, and never split a surrogate pair. */
export function splitText(text: string, maxBytes: number): string[] {
    if (maxBytes < 4)
        throw new AppError(400, 'Summary instructions leave insufficient context for the transcript.');
    const parts: string[] = [];
    let start = 0;
    while (start < text.length) {
        let end = start, bytes = 0, boundary = start;
        while (end < text.length) {
            const cp = text.codePointAt(end)!;
            const length = cp > 0xffff ? 2 : 1;
            const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
            if (bytes + size > maxBytes)
                break;
            bytes += size;
            end += length;
            if ((text[end - 1] === '\n' || text[end - 1] === ' ') && bytes > maxBytes / 2)
                boundary = end;
        }
        if (end < text.length && boundary > start)
            end = boundary;
        parts.push(text.slice(start, end));
        start = end;
    }
    return parts;
}
