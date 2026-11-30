# Plugin Manager

Manage explicit registered code only. Preserve versioned atomic state, fail closed on corruption and reject unsafe IDs/paths/symlinks. Missing state means disabled. Serialize lifecycle changes and discard stale asynchronous hook/route results. Keep extension failures isolated with safe errors and cooperative deadlines. Disabled routes must fail on the backend. Do not claim sandboxing, durable delivery or exactly-once semantics.
