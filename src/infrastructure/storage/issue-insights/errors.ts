import type { ErrorCode } from './contracts';

export class StorageError extends Error {
    constructor(readonly code: ErrorCode) { super(code); }
}

export function ensure(condition: unknown, code: ErrorCode = 'invalid'): asserts condition {
    if (!condition) throw new StorageError(code);
}

export function codeOf(error: unknown): ErrorCode {
    if (error instanceof StorageError) return error.code;
    const e = error as { code?: string; errcode?: number } | undefined;
    if (e?.code === 'ENOSPC' || e?.code === 'EDQUOT') return 'space';
    switch ((e?.errcode ?? 0) & 255) {
        case 5: case 6: return 'busy';
        case 11: case 26: return 'corrupt';
        case 13: return 'space';
        case 19: return 'conflict';
        case 8: return 'read-only';
        default: return 'io';
    }
}
