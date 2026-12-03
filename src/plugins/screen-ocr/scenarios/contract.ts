/** Metadata shared by scenario modules and the picker. Registration requires no handler. */
export interface ScenarioMetadata {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly availability: 'not-available' | 'available';
}
