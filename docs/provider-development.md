# Developing providers

Providers are base application components. Disabling plugins never disables model settings. All implementations and registration live in this repository.

## Zoom

Keep Zoom browser interaction in `src/providers/meeting/zoom/`. The worker consumes `join/` through functions, hooks and a shared `AdmissionError` class. Keep worker orchestration outside the provider and shared Chromium launch code in `src/infrastructure/browser/`. Preserve upstream and modification notices when editing derived files. Update [third-party notices](../THIRD_PARTY_NOTICES.md) when moving or modifying them.

The recursive test runner includes `tests/providers/meeting/zoom/*.test.ts`. The compatibility command `npm run test:vendor` runs the same two standalone scripts separately in CI. Each script reports its own checks and exits with a failure status if any check fails.

## Batch STT

Implement `STTProvider` from `src/providers/stt/types.ts` in a new provider directory. Supply a stable `id`, display `name`, accurate capabilities, synchronous configuration availability and `transcribe(input): Promise<STTResult>`. The input is an already validated completed-file Readable, size, selected language/diarization and optional AbortSignal. Core owns the stream and closes it on success or failure; do not close its descriptor separately. A provider must consume the stream with bounded upload/response handling and combine cancellation with a finite request deadline.

Return provider/model strings, full text, language, creation timestamp and finite nonnegative segments where end >= start. Include speaker numbers only when actually returned and requested. They represent anonymous voices, not identities. Translate provider-specific payloads and failures inside the adapter. Use `ProviderError` with a safe message and `configuration`, `request`, `response` or `timeout` code; never include response bodies or keys in exceptions.

Deepgram is the real example: `src/providers/stt/deepgram/index.ts` owns Nova-3, language parameters, utterances, diarization, authentication, redirect rejection, the 11-minute timeout and 64 MiB response ceiling. `check.ts` verifies authentication separately without uploading audio. Batch upload streaming does not implement streaming speech recognition. Add a distinct live-STT contract when a real engine requires it.

Register providers in `src/server/composition.ts` using `STTRegistry`. Deepgram, Whisper and GigaAM-v3 have independent adapters. The server resolves the selected provider’s connection and global language and diarization once, at job start. Manual clients read `GET /api/sessions/:id/transcription` and submit the selected destination’s `formVersion` with `provider` and `audioFileId`. The version binds the audio and effective provider configuration. Old POST fields `language` and `diarize` have no effect. Deepgram automation keeps its planned connection and uses the language and diarization saved when the transcription step begins.

Deepgram supports the Nova-3 language choices, including `language=multi`, and optional speaker diarization. Whisper talks to whisper.cpp and supports explicit languages and Auto-detect with multilingual models. GigaAM-v3 talks to gigastt and uses Russian. Each local provider has its own saved server address and installation fallback. Local adapters produce timestamps and have no diarization. An unavailable local provider fails its job explicitly. [Whisper setup](whisper.md) · [GigaAM-v3 setup](gigaam.md)

## LLM

Implement `LLMProvider` in `src/providers/llm/types.ts`: identity, configuration availability, `describe(model, effort)` and `generate(preparedMessages)`. Description provides context and output limits, a conservative-fallback flag and supported reasoning preferences where known. The normalized result contains summary text, provider/model identity and input/output usage. Provider identity and model are required in normalized results, including fixture implementations.

Core supplies prepared system/user messages, model and effort, and an optional server-side credential snapshot. Structured consumers such as project overviews may set the provider-neutral `responseFormat: 'json'`. Chat Completions adapters map it to JSON object mode, and Core checks the returned structure and every citation against the supplied meetings. Ordinary summaries request text. Core owns transcript preparation, grounding, splitting, progress, request ceilings and merging. The provider owns endpoint, authentication, wire parameters, safe errors, timeout/cancellation, finish-reason/refusal checks and response-size enforcement. Never send returned reasoning content to users as summary text.

`openai/index.ts` and `zai/index.ts` specialize `ChatProvider`. `model-policy.ts` defines windows, output allowances and reasoning rules for GPT-4.1/GPT-5 and supported GLM families. OpenAI uses `max_completion_tokens`. z.ai uses `max_tokens` and model-specific `thinking` or `reasoning_effort`. Unknown IDs receive the conservative 16,384/4,096 policy and accept model-default reasoning only. New model families need evidence and fixtures before receiving larger limits.

`openai-compatible/index.ts` uses the shared Chat Completions transport with the saved profile's base URL, model ID and optional Bearer key. Server composition registers profiles by stable ID. A summary job captures its provider at startup so edits to a profile apply to future jobs. Compatible models use the conservative 16,384/4,096 policy and model-default reasoning.

Providers used for standalone Jira previews of historical summaries expose a nonsecret `destination` with the actual endpoint, an optional connection revision and, for profile-bound models, the configured model ID. Core records a fingerprint of the provider ID, endpoint, connection revision, selected model and effort when starting a summary. Keep tokens out of these fields. New summaries prepare drafts through the normal summary request when Jira context is available.

Register an instance with `LLMRegistry` in the composition root. Add persistent preferences through the settings adapter while preserving encrypted data for other providers. A new implementation such as Ollama can use the same prepared-message contract without changing the summary algorithm; it is not implemented here. Connection checks live in `providers/llm/check.ts` and are distinct from generation.

## Shutdown

Pass the supplied `signal` to each transport and combine it with the provider timeout. Release streams, subprocesses and temporary files on abort. A batch STT adapter with preparatory steps must also check `input.stopping` before each subsequent request. Core performs this check between summary requests. A final response received during the grace period can still be saved. Cancellation cannot establish whether a provider processed a request. See [graceful shutdown](architecture.md#graceful-shutdown).

## Configuration and testing

Never expose a key in registry metadata or frontend code. Reuse the secure credential infrastructure; preserve existing encryption keys, preference defaults and unknown credential fields. Configuration availability does not prove connectivity, balance, permissions or model access.

Use mock HTTP transports, temporary recording directories and fake provider interfaces. Cover request shape, response normalization, timing/diarization, cancellation, deadlines, malformed/oversized responses, refusal/output exhaustion and credential redaction. Verify old successful files survive failures and restart recovery makes no paid calls. Run `npm run typecheck`, `npm test`, `npm run test:vendor` and `npm run build`. `tests/providers/contracts.test.ts` demonstrates fake STT/LLM operation through real Core services; the existing transcription/summary suites cover regression behavior.
