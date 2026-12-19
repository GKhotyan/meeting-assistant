# Whisper integration diagnostic audit

The original comparison recording could not be identified. The audit traced the running service and the application adapter, and ran all comparison modes with a 37.245-second anonymous Russian speech sample. The experiments reproduced **word breaks in the raw whisper-server response**. They did not reproduce the reported late-recording decline on real meeting audio. Production code, configuration and the running service were left in place.

## 1. Running service and verified test model

| Item | Observation |
| --- | --- |
| Host | Apple M1 Pro, 16 GiB RAM, macOS 14.5, arm64 |
| Meeting Assistant address | Saved setting points to `http://host.docker.internal:18178`. A native request to `127.0.0.1:18178/health` returned `{"status":"ok"}`. |
| Running process | PID 86598. Command shown below. The process has `libwhisper.1.8.2.dylib`, the Metal backend library and Metal driver files mapped. |
| Model in the running process | Startup argument points at `model.bin` under a temporary build directory. The file and binary paths no longer resolve on disk. The process remains alive. The live weights, checksum and quantization cannot be independently verified from `/health` or the UI model label. |
| Model used in the benchmark | Multilingual Whisper Large V3 Turbo in legacy GGML `.bin`, revision `5359861c739e955e79d9a303bcbc70fb988958b1`. Verified 1,624,555,275 bytes and SHA-256 `1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69`. Loader reported `ftype=1` (mostly FP16, 1D tensors excluded), `qntvr=0`, four text decoder layers, and text/audio context sizes of 448/1500. No low-bit quantization. |
| Benchmark server | Rebuilt [whisper.cpp v1.8.2](https://github.com/ggml-org/whisper.cpp/tree/v1.8.2) at tag commit `4979e04f5dcaccb36057e059bbaed8a2f5288315` with Release, `GGML_METAL=ON` and `GGML_METAL_EMBED_LIBRARY=ON`. Logs confirmed four threads and Metal on the M1 Pro. The CPU run used the same binary and weights with `--no-gpu`, and logs confirmed CPU/Accelerate execution. See the [pinned model file](https://huggingface.co/ggerganov/whisper.cpp/blob/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo.bin). |

```text
/private/tmp/ma-whisper.YYUFEM/build/bin/whisper-server -m /private/tmp/ma-whisper.YYUFEM/model.bin --host 127.0.0.1 --port 18178
```

The documented installation pins the same weights used in the benchmark. The app publishes the configured label `large-v3-turbo` with `modelSource: configuration`. That label is not a measurement of live weights. See [installation instructions](whisper.md) and [the GGML weight-type enum](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/ggml/include/ggml.h#L431).

## 2. Request and response path before the fix

- A completed session supplies one ready audio file. The service accepts a nonempty file up to 2 GB and permits one active transcription per application instance. Whisper accepts Russian without diarization. [Transcription service](../src/core/transcription/service.ts) · [Whisper adapter](../src/providers/stt/whisper/index.ts)
- The adapter runs FFmpeg on the entire Matroska/WebM stream and selects its first audio stream with `-map 0:a:0`. It downmixes to mono and resamples to 16 kHz, producing signed 16-bit little-endian PCM. Node writes one private, seekable RIFF/WAV with exact lengths. There is no application chunking, overlap or per-channel recognition. The 256 MiB WAV cap is about 2 h 19 min 49 s of mono PCM. Exceeding it fails the operation. [Converter](../src/providers/stt/whisper/audio.ts)
- The adapter issues one `POST /inference` with multipart fields `file` (filename `audio.wav`, MIME `audio/wav`), `language=ru` and `response_format=verbose_json`. The client rejects redirects and has an 11-minute timeout covering conversion, upload, inference and response parsing. JSON is capped at 64 MiB. The optional connectivity probe uses `GET /health`, five seconds and 4 KiB. [Whisper adapter](../src/providers/stt/whisper/index.ts)
- The observed server has no `--convert` flag. With v1.8.2 defaults it reads the supplied WAV in memory and decodes mono PCM to float32 at 16 kHz via miniaudio. Its HTTP read and write timeouts are each 600 s. These are socket timeouts. App inference still has the separate 11-minute deadline. The server calls `whisper_full_parallel` with one processor, which delegates to `whisper_full`. Whisper internally advances its decoding windows over the entire input. [Server](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/examples/server/server.cpp#L798) · [Audio reader](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/examples/common-whisper.cpp#L42) · [Decoder](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/src/whisper.cpp#L7762)
- The server's `output_str` appends a newline after every segment. The adapter trims the outer whitespace of `text`, trims each individual segment, and copies segment times in seconds. It never reconstructs the full text from segments. The UI preserves embedded newlines in the full text and uses segment starts to seek playback. The Whisper summary input uses the full text as saved. The adapter discards raw token probabilities and token timestamps. Segment validation checks finite nonnegative starts and ends at or after their own starts. It does not check ordering, overlap or bounds against media duration. [Server formatter](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/examples/server/server.cpp#L446) · [UI](../public/meeting.js) · [Summary input](../src/core/summary/source.ts)
- The app does not automatically retry Whisper, append segments across requests or merge a failed replacement into a saved transcript. A successful replacement replaces the prior result. The v1.8.2 server serializes requests on a mutex and reuses a model context. It resets request parameters after normal completion and clears the result list at the start of decoding. Rolling prompt history is separate and can survive calls with `no_context=false`. A repeated phrase can therefore come from a new decode, including possible conditioning on an earlier request. A manual retry cannot duplicate segments by appending them in Meeting Assistant. Early returns in the upstream handler also bypass the normal parameter reset, so experimental overrides must stay off the live server. [Service](../src/core/transcription/service.ts) · [Server handler](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/examples/server/server.cpp#L798) · [Decoder state](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/src/whisper.cpp#L6797)

### Parameters with the observed launch flags

Every parameter below is supported as a multipart override in this version. The current adapter sends only `language` from this list. Source references are the [request parser](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/examples/server/server.cpp#L470), [inference parameter mapping](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/examples/server/server.cpp#L893) and [decoder](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/src/whisper.cpp#L6893).

| Parameter | Effective baseline | Significance |
| --- | --- | --- |
| `no_context` | `false` | `true` clears past prompt at call entry. Rolling text context builds again within the same recording. On a fresh process, D can equal B by design. |
| `max_context` | Server `-1` keeps library `n_max_text_ctx=16384`. | Actual history budget is capped at half of the model's 448 text positions, with space reserved for the previous-token marker. Tested overrides are 64 and 128. Zero disables history conditioning in the decode loop. |
| `max_len` | Server default `0` maps to **60**. | With token timestamps enabled, the wrapper limits segments by the sum of token byte lengths using `strlen`, so Russian text reaches this limit much sooner than a 60-character reading suggests. |
| `split_on_word` | `false` | The wrapper can break at subword token boundaries. `true` permits a break at a token beginning with a space. This is a token boundary heuristic. |
| `language` | `ru` | Fixed Russian for decoding. No translation or automatic language selection. The verbose response can still include separately computed language probabilities. |
| `temperature` | `0.0` | Starting temperature. The response's per-segment temperature field is the configured initial value. |
| `temperature_inc` | `0.20` | Allows higher-temperature fallback on failed decoding criteria. History is reused only when the current temperature is below 0.5. |
| `beam_size` | `-1` | The server selects greedy sampling unless beam size exceeds 1. Greedy `best_of` defaults to 2. |
| `audio_ctx` | `0` | Uses the model's normal audio context, 1500 for the verified model. Zero does not disable internal audio windows. |
| `no_timestamps` | `false` | `verbose_json` enables token timestamps as well as segment timestamps. The current adapter requires segment start and end. |
| `vad` | `false` | No separate VAD model or segmentation pass. Decoder-level no-speech handling still applies. |

## 3. Reproduce the benchmark

Use the original WebM/Opus file when available, the same FFmpeg build as production for an exact comparison, and the pinned model and server from the [Whisper setup instructions](whisper.md). Record the input hash and keep the output directory private. The benchmark writes temporary WAVs, raw responses and text containing the audio's content. It starts a fresh server on loopback for each mode and sends no data outside the Mac. It exercises the real adapter in A with an instrumented HTTP transport, without creating a meeting or altering production data.

```sh
node --import tsx scripts/benchmark-whisper.ts \
  --audio /path/to/recording.webm \
  --server "$HOME/Applications/whisper.cpp-1.8.2/build/bin/whisper-server" \
  --model "$HOME/Models/whisper.cpp/ggml-large-v3-turbo.bin" \
  --out /tmp/whisper-investigation-new \
  --tail-seconds 240 --fragment-start 1200 --fragment-seconds 45
```

Set the fragment start and duration to a known problematic interval within the recording. Without those flags F uses the same tail as C. A and B use byte-identical WAVs; the benchmark verifies the SHA-256 of the actual adapter upload. C slices the same PCM at sample boundaries, keeps local segment times and records absolute offsets back to the full input. F-metal and F-cpu share identical fragment bytes, model and HTTP fields. Each mode saves its server command and log, input hash, HTTP status, unchanged raw response body, segment timeline, full text and durations. A also saves the adapter's normalized output. Optional modes `G0` and `Gword` change only `max_context=0` or `split_on_word=true`.

Measure A/B equivalence on fresh processes first. For prior-request contamination, run B twice on one isolated server then compare both responses with fresh B and with a second request using only `no_context=true`. Listen to the relevant time ranges against a human reference with punctuation, negations, technical terms and task IDs. Align the tail with the full run using `originalStart` and `originalEnd`. Exclude the cut-in phrase when comparing tail quality. Check repeated phrases against the audio to distinguish legitimate repeats from hallucinations. For first/second-half quality, use matched windows and count word insertions, substitutions and omissions against the reference. Counts of capital letters or punctuation alone cannot measure quality.

## 4. Observed results on anonymous synthetic speech

The input was rendered locally with macOS Milena at 165 words/min and encoded as WebM/Opus. It includes Russian negations and two spoken task numbers. Timing below is HTTP elapsed time, excluding server startup. A's conversion, upload verification and request together took 3.66 s. Each run was measured once.

| Mode | Input and change | HTTP time | Segments | Possible midword boundaries |
| --- | --- | ---: | ---: | ---: |
| A | Full, Meeting Assistant adapter | 3.55 s | 23 | 7 |
| B | Full, direct baseline | 2.96 s | 23 | 7 |
| C | Final 20 s for this short fixture | 1.94 s | 13 | 3 |
| D | Full, `no_context=true` | 3.05 s | 23 | 7 |
| E64 | Full, `max_context=64` | 2.96 s | 23 | 7 |
| E128 | Full, `max_context=128` | 2.95 s | 23 | 7 |
| F-metal | 25–37 s, Metal | 1.76 s | 9 | 2 |
| F-cpu | Same 12 s, CPU | 14.20 s | 9 | 2 |
| G0 | Full, `max_context=0` | 3.03 s | 23 | 7 |
| Gword | Full, `split_on_word=true` | 3.02 s | 18 | 0 |

- A and B returned identical parsed raw JSON. A's stored full text is the raw server text with outer whitespace removed. Examples from B include `расп\nознавания`, `а\nудио`, and `терм\nинов`. B also puts a newline between `АБС` and `-123`. The same decoded characters result from joining the raw segments without a separator in B and Gword. Gword moves segment boundaries and removes the demonstrated within-word breaks. It still misrecognizes «препинания» as «припинания».
- No exact repeated segment of three or more normalized words, overlap greater than 20 ms, inter-segment gap over two seconds, or segment outside the media bounds appeared in this sample. That check does not exclude repetitions that straddle different segment boundaries. The full baseline retained «не будем», «не нужно» and «Не удаляйте», and included punctuation and capitals in both halves. Neither half was checked against a manually timed reference. The decoder formatted the IDs as «АБС-123» and «АБС-248». The tail changed the second ID to Latin «ABS-248» and got «препинания» right. A different result after cutting the input does not establish that context caused either change.
- B and D matched in full parsed JSON with fresh servers. E64, E128 and G0 all preserved the full baseline text on this sample. E64 and G0 changed at least one segment boundary, and E128 preserved the segment texts and boundaries while changing other JSON fields.
- CPU and Metal produced identical full text and all nine segment intervals. Token-level JSON differed. CPU was about 8.1 times slower on this fragment. This single short comparison gives no quality or throughput guarantee for a full meeting.
- The initial sandboxed Metal run failed to allocate a Metal buffer. The reported results come from a successful run outside the sandbox with a separate server for each mode.

## 5. Recommendations and open questions

1. **Validate the segment fix on the real recording.** Try `split_on_word=true` as a single experimental override. Compare raw `text` and segment texts with the baseline. Also compare concatenating untouched segment strings before trimming. Keep punctuation and spaces when gluing fragments. Restoring breaks demonstrates a formatting fix. A lost word in raw decoder output needs a decoding or audio investigation.
2. **Use C, E64, E128 and G0 to localize the second-half decline.** Keep input and model hashes fixed and check a timed human reference. D tests clearing the start state. A warm-server experiment separately tests whether earlier requests influence later ones. Leave production defaults in place until the problematic file supplies evidence.
3. **Audit the input when words or negations are absent.** Listen to source and normalized audio at the same timestamps. Check whether the first source audio stream and mono downmix preserve the relevant speaker, especially on multichannel recordings. Compare spelling and task IDs against the reference using both human listening and raw token probabilities. Treat token probabilities as diagnostic clues.
4. **Record the active model identity before the next deployment.** Keep the executable and verified weights at stable paths and retain the startup log and checksum. The current live files are missing from disk, so the exact identity of the live weights remains unverified. The benchmark's rebuilt server and verified model do not establish which bytes the live process loaded.

## 6. Follow-up implementation and verification

The current adapter sends `split_on_word=true` and `no_context=true`. No other decoding parameter was changed. When the response text matches the v1.8.2 newline formatter, the adapter reconstructs text from the original segment strings before trimming the display segments. It preserves explicit whitespace and rejoins native token continuations. For ambiguous boundaries without token metadata it keeps the server's separator. A compatible response with its own full text retains that text, including when segments are absent.

Timeline validation uses the number of decoded PCM samples written to the uploaded WAV. Unordered, overlapping, reversed, negative and out-of-bounds intervals fail the new job. One centisecond at EOF is allowed for timestamp rounding. Segments are neither reordered nor clipped. The service retains the last successful transcript if a replacement fails.

### Context isolation experiment

Two anonymous Russian recordings covered engineering (task IDs, release and audio processing, 37.245 s) and botany (chloroplasts, mycorrhiza and herbarium, about 13.3 s). Used the same verified v1.8.2 binary, model hash and Metal configuration. Sent each recording as the target in three cases and swapped the clips for a second series.

| Target | Fresh process | Prior clip on same process, no reset | Prior clip on same process, reset |
| --- | --- | --- | --- |
| Engineering, after botany | Reference | Same text, segment boundaries differed by up to 0.48 s | Same text and all segment boundaries as fresh |
| Botany, after engineering | Reference | Same text, segment boundaries differed by up to 0.02 s | Same text and all segment boundaries as fresh |

The reset results can still differ from the fresh raw JSON in `no_speech_prob`, which the adapter does not store. Neither clip showed leaked vocabulary in its full text. The reproducible difference in timing without a reset, and the match after reset, support clearing text context at the start of each meeting. This does not disable rolling context inside a meeting.

To reproduce, use the same command as above with two distinct WebM files and these options.

```sh
--audio target.webm --context-audio prior.webm --modes A,B,Wfresh,Wwarm,Wreset
```

Swap target and prior and choose a new output directory for the second run. The benchmark stores both raw responses for the warm and reset modes. A and B now exercise the current adapter and its identical direct request. Use `Blegacy` for the pre-fix direct reference when reproducing the remaining historical modes from section 4.

A and B returned identical parsed raw JSON on both clips. In A the saved text was a single clean line per clip and preserved punctuation and task ID formatting. Unit tests cover the multipart fields, subword reconstruction, whitespace and punctuation, canonical text without segments, and rejection of invalid timelines. The browser test checks flags on successive requests and verifies that a bad timeline cannot overwrite the successful transcript or silently change its timestamps. The production server remained active on port 18178 throughout. No experiments were sent to it.

Verification passed on the M1 Pro for 377 application tests, all 20 Chrome browser scenarios, TypeScript checks, vendor tests, runtime smoke, and the standard Compose configuration and image build.

### Remaining risks

The original long recording is still unidentified, so recognition errors, repeated speech and late-recording decline on it remain unverified. A reset is not an accuracy guarantee. Non-native responses may omit token metadata and therefore retain ambiguous separators. If upstream has already replaced malformed text with a replacement character, the adapter cannot recover the original character. Strict timing validation may reject some server outputs that an older adapter accepted. The explicit error and preserved prior result allow inspection without quietly resynchronizing the text.
