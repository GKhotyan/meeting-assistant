import { statfsSync } from 'node:fs';
import { AppError } from '../meetings/types';

const MiB = 1024 * 1024;
export const recordingSpaceInterval = 5000;

export interface RecordingSpacePolicy {
    minimumFreeBytes: number;
    finalizationReserveBytes: number;
}

export const defaultRecordingSpace: RecordingSpacePolicy = {
    minimumFreeBytes: 256 * MiB,
    finalizationReserveBytes: 16 * MiB,
};

export function filesystemCapacity(directory: string) {
    const { blocks, bavail, bsize } = statfsSync(directory);
    const totalBytes = blocks * bsize;
    const availableBytes = bavail * bsize;
    if (!Number.isFinite(totalBytes) || totalBytes <= 0 ||
        !Number.isFinite(availableBytes) || availableBytes < 0 || availableBytes > totalBytes)
        throw Error('Invalid filesystem capacity');
    return { totalBytes, availableBytes };
}

export function recordingCapacity(directory: string, available?: (directory: string) => number,
    policy = defaultRecordingSpace) {
    try {
        const capacity = available ? { availableBytes: available(directory) } : filesystemCapacity(directory);
        if (!Number.isFinite(capacity.availableBytes) || capacity.availableBytes < 0) throw Error();
        return { ...capacity, minimumStartBytes: policy.minimumFreeBytes + policy.finalizationReserveBytes };
    } catch {
        throw new AppError(503, 'Could not check free space on the recordings volume. Check the recordings volume.');
    }
}

export function checkRecordingSpace(directory: string, chunkBytes = 0, finalizing = false,
    available?: (directory: string) => number, policy = defaultRecordingSpace) {
    // Muxing needs a concatenated stream and an output in addition to the saved chunks.
    const { availableBytes: free, minimumStartBytes } = recordingCapacity(directory, available, policy);
    const required = chunkBytes * 2 + (finalizing ? policy.finalizationReserveBytes : minimumStartBytes);
    if (free < required)
        throw new AppError(503, `Low disk space on the recordings volume (${Math.floor(free / MiB)} MiB available, ${Math.ceil(required / MiB)} MiB required). Free space and try again. Saved recovery chunks are kept.`);
}

export function recordingStorageFault(error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOSPC' || code === 'EDQUOT'
        ? 'Recording storage is full or over quota. Saved recovery chunks are kept.'
        : String(error);
}
