import { Controller as CoreController, type Worker } from '../../src/core/meetings/controller';
import { meetingAccounts } from '../../src/server/composition';
export class Controller extends CoreController {
    constructor(root: string, spawn: (dir: string) => Worker) { super(root, spawn, () => meetingAccounts(root)); }
}
export { validateInput, type Worker } from '../../src/core/meetings/controller';
