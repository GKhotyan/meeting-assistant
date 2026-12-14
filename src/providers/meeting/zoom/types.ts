import type { ZoomState } from '../../../infrastructure/settings/zoom-settings';
export type BrowserInput = {
    type: 'click';
    x: number;
    y: number;
} | {
    type: 'drag';
    x: number;
    y: number;
    toX: number;
    toY: number;
} | {
    type: 'key';
    key: string;
} | {
    type: 'text';
    text: string;
} | {
    type: 'scroll';
    deltaY: number;
};
export interface LoginDriver {
    start(email: string, password: string): Promise<void>;
    verify(): Promise<boolean>;
    problem(): Promise<string>;
    requiresAction?(): Promise<boolean>;
    state(): Promise<ZoomState>;
    frame(): Promise<Buffer>;
    failureFrame?(): Promise<Buffer>;
    input(action: BrowserInput): Promise<void | {
        credentialsChanged: boolean;
    }>;
    close(): Promise<void>;
}
