# Providers

Implement public STT/LLM contracts without importing job orchestration or owning meetings. Keep endpoints, authentication, wire parameters, model policies and normalization inside providers. Preserve bounded streams/responses, timeouts/cancellation and safe typed errors. Register implementations through server composition; use mock transport tests. Do not add provider-specific branches to Core. Changes to Zoom capture/account behavior need a concrete recording/recovery requirement, not incidental refactoring.
