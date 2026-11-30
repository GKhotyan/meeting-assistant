import { AppError } from '../core/meetings/types';
export class ProviderError extends AppError {
    constructor(readonly provider: string, readonly code: 'configuration' | 'request' | 'response' | 'timeout', message: string, status = 502) { super(status, message); }
}
