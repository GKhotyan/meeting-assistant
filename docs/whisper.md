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

The model revision is `5359861c739e955e79d9a303bcbc70fb988958b1`. Keeping the downloaded source archive and model at the paths above makes the setup independent of temporary directories.

## Run whisper-server

Start the server on the Mac loopback interface:

```sh
"$HOME/Applications/whisper.cpp-1.8.2/build/bin/whisper-server" \
  -m "$HOME/Models/whisper.cpp/ggml-large-v3-turbo.bin" \
  --host 127.0.0.1 --port 18178
```

Leave this process running while using local transcription. In its startup output, verify `GPU name: Apple M1 Pro` and `using Metal backend` on the tested M1 Pro. The model identity is supplied by installation configuration because the HTTP response does not identify the loaded weights.

## Connect Docker Compose

Docker Desktop for Mac exposes the host to the app container as `host.docker.internal`. In the Compose installation environment, set:

```dotenv
WHISPER_SERVER_URL=http://host.docker.internal:18178
```

Set this in the existing environment file used by your installation. The setting contains only the local server address, not a credential. Recreate the app service so it receives the environment value. Do not publish port 18178 to the network. The server itself listens only on Mac loopback.

Check connectivity from the app container, replacing `meeting-assistant-app-1` with its name if needed:

```sh
docker exec meeting-assistant-app-1 \
  curl -i http://host.docker.internal:18178/health
```

HTTP 200 with `{"status":"ok"}` means the model is ready. HTTP 503 with `{"status":"loading model"}` means wait for model loading and check again. Meeting Assistant also provides **Settings → Whisper → Check connection**, which runs the readiness check from the backend.

## Run the first transcription

Open a completed meeting in Meeting Assistant and select **Transcription**. Choose **Whisper (local)**, select a finalized audio file, keep **Russian** selected, and leave **Identify speakers** disabled. Start transcription. The app converts the completed WebM/Opus recording to mono PCM WAV at 16 kHz and sends it to the configured local server. The transcript page shows the saved text, provider and model, timed segments, and the full transcript. A summary can be generated from the saved transcript through the existing Summary tab. The Whisper path does not need a Deepgram key and does not fall back to Deepgram if the local server is unavailable.

The implementation was checked with a short anonymous Russian recording containing two known phrases and a pause. The browser/API path was exercised once against a local test HTTP engine and once against the native whisper.cpp v1.8.2 server with the real `large-v3-turbo` weights on an M1 Pro. These checks establish short-file batch transcription for that setup. They do not characterize hour-long meeting throughput, memory use, or recognition quality on varied meeting audio.

Whisper timestamps are the engine's segment boundaries, stored in seconds with fractional values. They are not corrected to estimate the first spoken word after a pause. In the two-phrase test, the second segment starts at 1.88 seconds according to Whisper, while the speech after the pause begins later in the recording.
