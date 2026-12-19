import { AppError } from './meetings/types';
import { JsonContentError } from './read-file';

type Category = 'Read error' | 'Unsafe storage path' | 'Invalid UTF-8' | 'Invalid JSON' | 'Invalid configuration' | 'Decryption error';

export interface ConfigurationSource {
    file: string;
    subsystem: string;
    recovery: string;
    status?: number;
}

export class ConfigurationLoadError extends AppError {
    constructor(source: ConfigurationSource, category: Category) {
        super(source.status ?? 409, `${source.subsystem}: ${category} in ${source.file}. ${source.recovery}`);
    }
}

/** Source labels and recovery instructions are application constants. Never attach the original error. */
export function loadConfiguration<T, V>(source: ConfigurationSource, read: () => T, validate: (value: T) => V): V {
    let value: T;
    try { value = read(); }
    catch (error) {
        if (error instanceof ConfigurationLoadError) throw error;
        throw new ConfigurationLoadError(source, error instanceof JsonContentError ? error.category : 'Read error');
    }
    try { return validate(value); }
    catch {
        throw new ConfigurationLoadError(source, 'Invalid configuration');
    }
}

export const restoreAndRestart = 'Check file access or restore a known-good copy from backup, then restart the application.';
