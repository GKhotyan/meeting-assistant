# Plugin SDK

Keep this package self-contained and minimal. Expose safe read-only snapshots, scoped operations and typed lifecycle/events/hooks/UI contracts. Never expose credentials, mutable sessions, arbitrary routes/imports or worker controls. Check all built-in plugins and architecture tests after changes. Additive optional fields may retain API v1; breaking contracts require versioning and migration documentation. Document real supported slots separately from future ideas.
