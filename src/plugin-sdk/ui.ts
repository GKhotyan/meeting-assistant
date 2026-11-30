/** Only meeting tabs are implemented in API v1. Other slots require a future contract. */
export interface UIContribution {
    type: 'meeting-tab';
    id: string;
    title: string;
}
