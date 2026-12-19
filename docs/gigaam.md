# Local GigaAM-v3

Meeting Assistant uses the Russian GigaAM-v3 E2E RNN-T model through gigastt. It sends a completed WebM/Opus recording to gigastt and saves the returned text and timed segments. The model handles punctuation and text normalization. [Model card](https://huggingface.co/ai-sage/GigaAM-v3) · [gigastt API](https://github.com/ekhodzitsky/gigastt/blob/v2.23.0/docs/api.md)

## Install on Apple Silicon

Download and verify the gigastt 2.23.0 macOS ARM64 release, then download the E2E RNN-T ONNX weights into a persistent directory. gigastt verifies the weights as they download. [gigastt 2.23.0 release](https://github.com/ekhodzitsky/gigastt/releases/tag/v2.23.0)

```sh
gigaam_setup="$(mktemp -d)"
curl -fL 'https://github.com/ekhodzitsky/gigastt/releases/download/v2.23.0/gigastt-2.23.0-aarch64-apple-darwin.tar.gz' \
  -o "$gigaam_setup/gigastt.tar.gz"
(
  cd "$gigaam_setup" &&
  printf '%s  %s\n' '80c0ec902bfd0867b2133e9f30662ce1a1a3248c8a1912664aa2d3f98a084b60' gigastt.tar.gz |
    shasum -a 256 -c &&
  tar -xzf gigastt.tar.gz &&
  install -d "$HOME/Applications/gigastt-2.23.0" "$HOME/Models/gigaam-v3-e2e-rnnt" &&
  install -m 755 gigastt "$HOME/Applications/gigastt-2.23.0/gigastt" &&
  install -m 644 LICENSE NOTICE "$HOME/Applications/gigastt-2.23.0/"
)

"$HOME/Applications/gigastt-2.23.0/gigastt" download \
  --model-dir "$HOME/Models/gigaam-v3-e2e-rnnt" \
  --model-variant e2e_rnnt --skip-diarization
```

## Start the server

Run gigastt on Mac loopback. Keep the process running while transcribing meetings.

```sh
"$HOME/Applications/gigastt-2.23.0/gigastt" serve \
  --offline --host 127.0.0.1 --port 9876 \
  --model-dir "$HOME/Models/gigaam-v3-e2e-rnnt" \
  --model-variant e2e_rnnt --execution-provider cpu --pool-size 1
```

`http://127.0.0.1:9876/health` reports the loaded model. Look for `gigaam-v3-e2e-rnnt`. `http://127.0.0.1:9876/ready` reports whether a transcription slot is available. gigastt accepts up to 50 MiB per upload by default. To increase this limit for larger recordings, set `--body-limit-bytes` when you start the server.

## Connect Meeting Assistant

Open **Settings → GigaAM-v3 (local)**. With Docker Desktop choose **Use Docker Desktop address** to fill in `http://host.docker.internal:9876`. With a native Meeting Assistant process on the same Mac, enter `http://127.0.0.1:9876`.

Select **Check connection**, then **Save address**. Deployments can also supply `GIGAAM_SERVER_URL` through the Compose environment. The saved Settings address takes precedence. **Reset address** restores the installation address if provided.

Open a completed meeting and select **Transcription → GigaAM-v3 (local)**. Choose a finalized audio file. The GigaAM-v3 E2E RNN-T model recognizes Russian, so the provider settings show Russian as a fixed language. Batch transcription includes timed segments. Its results can be used to generate a summary through the existing **Summary** tab.
