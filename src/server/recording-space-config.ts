import { defaultRecordingSpace, type RecordingSpacePolicy } from '../core/recording/space';

export function recordingSpaceConfig(env: NodeJS.ProcessEnv): RecordingSpacePolicy {
    function bytes(name: string, fallback: number) {
        const value = env[name];
        if (value === undefined) return fallback;
        const result = Number(value) * 1024 ** 2;
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(result) || result <= 0 || result > Number.MAX_SAFE_INTEGER / 4)
            throw Error(name + ' must be a positive whole number of MiB.');
        return result;
    }
    return {
        minimumFreeBytes: bytes('RECORDING_MIN_FREE_MIB', defaultRecordingSpace.minimumFreeBytes),
        finalizationReserveBytes: bytes('RECORDING_FINALIZATION_RESERVE_MIB', defaultRecordingSpace.finalizationReserveBytes),
    };
}
