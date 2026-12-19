# Local Whisper on macOS

This guide installs the tested local batch transcription setup on Apple Silicon. The tested engine is whisper.cpp **v1.8.2**, built with Metal, and the multilingual `large-v3-turbo` GGML model.

## Build the server and install the model

Install Xcode Command Line Tools and CMake on the Mac. The commands below keep source, build output, and model weights in stable paths under your home directory.

```sh
mkdir -p "$HOME/Applications" "$HOME/Models/whisper.cpp"
cd "$HOME/Applications"
curl -fL https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v1.8.2 -o whisper.cpp-v1.8.2.tar.gz
tar -xzf whisper.cpp-v1.8.2.tar.gz
cmake -S whisper.cpp-1.8.2 -B whisper.cpp-1.8.2/build \
  -DCMAKE_BUILD_TYPE=Release \
  -DGGML_METAL=ON \
  -DGGML_METAL_EMBED_LIBRARY=ON
cmake --build whisper.cpp-1.8.2/build --target whisper-server -j4

curl -fL 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo.bin' \
  -o "$HOME/Models/whisper.cpp/ggml-large-v3-turbo.bin"
shasum -a 256 "$HOME/Models/whisper.cpp/ggml-large-v3-turbo.bin"
```

The model file is 1,624,555,275 bytes. Confirm that the checksum is exactly:

```text
1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69
```

The model revision is `5359861c739e955e79d9a303bcbc70fb988958b1`. The file is legacy GGML with mostly FP16 weights and no low-bit quantization. Verify the checksum before starting the server and keep a record next to the executable.

```sh
engine_dir="$HOME/Applications/whisper.cpp-1.8.2"
model_file="$HOME/Models/whisper.cpp/ggml-large-v3-turbo.bin"
(
  set -e
  cd "$HOME/Models/whisper.cpp"
  printf '%s  %s\n' \
    '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69' \
    'ggml-large-v3-turbo.bin' | shasum -a 256 -c -
  {
    printf '%s\n' \
      'whisper.cpp v1.8.2 / 4979e04f5dcaccb36057e059bbaed8a2f5288315' \
      'Release, Metal, embedded Metal library' \
      'multilingual large-v3-turbo / 5359861c739e955e79d9a303bcbc70fb988958b1'
    shasum -a 256 "$engine_dir/build/bin/whisper-server" "$model_file"
  } > "$engine_dir/install-manifest.txt"
)
```

Keep the complete build directory. The executable loads libraries from its build tree. Keep the weights and manifest outside temporary directories so they can be checked and reused after a restart.

## Run whisper-server

For a new installation alongside a running server, first start the verified executable on an unused loopback port such as 18179. Leave the existing server and the saved Meeting Assistant URL in place during this check. On a first installation, or after verifying a replacement and scheduling the switch, use port 18178.

```sh
"$HOME/Applications/whisper.cpp-1.8.2/build/bin/whisper-server" \
  -m "$HOME/Models/whisper.cpp/ggml-large-v3-turbo.bin" \
  --host 127.0.0.1 --port 18178 2>&1 | tee -a \
  "$HOME/Applications/whisper.cpp-1.8.2/whisper-server.log"
```

Leave this process running while using local transcription. Verify `Apple M1 Pro`, `using Metal backend`, `ftype = 1` and `qntvr = 0` in the startup log for this installation. Keep the log private because the server can log request information. Check `/health` and complete a test transcription with anonymous audio before switching Meeting Assistant to a replacement. The app's model label comes from configuration because the HTTP response does not identify the loaded weights.

## Connect Meeting Assistant

Open **Settings → Whisper (local)** next to **Deepgram**. Choose **Use Docker Desktop address** to fill in `http://host.docker.internal:18178`. Docker Desktop for Mac uses this hostname to reach the Mac from the app container. For a native Meeting Assistant process on the same Mac, enter `http://127.0.0.1:18178`.

Select **Check connection** to check the entered address from the backend. When the model is ready, select **Save settings** to use its address for new transcription jobs. **Reset address** restores the installation address if one was supplied and keeps your language selection. Keep port 18178 on Mac loopback.

For deployments that supply the initial address through Compose, set this in the existing installation environment file:

```dotenv
WHISPER_SERVER_URL=http://host.docker.internal:18178
```

Recreate the app service after changing its environment. A URL saved in Settings takes precedence.

You can also check connectivity from the app container:

```sh
docker compose exec -T app curl -i http://host.docker.internal:18178/health
```

HTTP 200 with `{"status":"ok"}` means the model is ready. HTTP 503 with `{"status":"loading model"}` means wait for model loading and check again. To check the server in a browser on the Mac, open `http://127.0.0.1:18178/health`.

## Run the first transcription

In **Settings → Transcription models → Whisper (local)**, set **Transcription language** and select **Save settings**. Choose an explicit language or **Auto-detect**. The app defaults to **Russian** until you save a different choice.

On whisper.cpp v1.8.2, Auto-detect sends `language=auto` with `detect_language=false` so the engine detects the language and continues transcribing. The app saves the requested mode and shows the detected language when the engine reports it. Transcription preserves the spoken language. Choose **English** with English-only `.en` models. Use a multilingual model such as `large-v3-turbo` for Auto-detect and other languages. [whisper.cpp v1.8.2 server](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/examples/server/server.cpp) · [Inference implementation](https://github.com/ggml-org/whisper.cpp/blob/v1.8.2/src/whisper.cpp)

Open a completed meeting and select **Transcription**. Choose **Whisper (local)**, select a finalized audio file, review the language, and select **Get transcription**. The app converts the completed WebM/Opus recording to mono PCM WAV at 16 kHz and sends it to the configured local server. The transcript page shows the saved text, provider and model, timed segments, and the full transcript. A summary can be generated from the saved transcript through the existing Summary tab. The Whisper path does not need a Deepgram key and does not fall back to Deepgram if the local server is unavailable.

The browser/API tests use a local mock engine. A separate native smoke test sent short synthetic English and Russian samples through the adapter to a running local whisper.cpp server. Explicit language selection and Auto-detect produced timed transcripts in the spoken language. Long recordings, other languages and English-only models were outside this native check.

Whisper timestamps are the engine's segment boundaries, stored in seconds with fractional values. They are not corrected to estimate the first spoken word after a pause. In the two-phrase test, the second segment starts at 1.88 seconds according to Whisper, while the speech after the pause begins later in the recording.

The adapter sends `split_on_word=true` to avoid splitting segments at subword tokens when possible and `no_context=true` to clear text history at the start of each request. Text context can still accumulate within one recording. The adapter checks segment order and overlap against the uploaded WAV duration, allowing one centisecond of rounding at the end. An invalid timeline fails the new job and preserves any previous successful transcript.
