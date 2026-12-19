import { AppError } from '../core/meetings/types';
export class ProviderError extends AppError {
    constructor(
        readonly provider: string,
        readonly code: 'configuration' | 'request' | 'response' | 'timeout' | 'rate-limit',
        message: string,
        status = 502,
        readonly upstreamStatus?: number,
        readonly outcomeUnknown = false,
    ) { super(status, message); }
}
