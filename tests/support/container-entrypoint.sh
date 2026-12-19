#!/usr/bin/env bash
set -euo pipefail

image=${1:?Pass the standard image tag}
container=
trap 'if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi' EXIT
run=(docker run --detach --network none --tmpfs /data)

container=$("${run[@]}" -e BIND_ADDRESS=127.0.0.1 "$image")
if ! docker exec -i "$container" node - <<'JS'
const { setTimeout: delay } = require('node:timers/promises');
(async () => {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch('http://127.0.0.1:8088/health', { signal: AbortSignal.timeout(200) });
      if (response.status === 200) return;
    } catch {}
    await delay(200);
  }
  throw Error('Container did not serve /health via its default entrypoint');
})().catch(error => { console.error(error); process.exitCode = 1; });
JS
then
  docker logs "$container" >&2
  exit 1
fi
docker stop "$container" >/dev/null
docker rm "$container" >/dev/null
container=

check_local_rejection() {
  container=$("${run[@]}" "$@" "$image")
  for ((attempt = 0; attempt < 60; attempt++)); do
    status=$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$container")
    if [[ "$status" == 'exited 1' && "$(docker logs "$container" 2>&1)" == *'Local mode requires a loopback BIND_ADDRESS'* ]]; then
      docker rm "$container" >/dev/null
      container=
      return
    fi
    if [[ "$status" == exited* ]]; then break; fi
    sleep 0.2
  done
  docker logs "$container" >&2
  echo "Expected the default entrypoint to reject this local access configuration" >&2
  exit 1
}

check_local_rejection
check_local_rejection -e BIND_ADDRESS=0.0.0.0
echo 'Container entrypoint passed: loopback publication, missing address, wildcard address'
