#!/usr/bin/env bash
set -euo pipefail

image=${1:?Pass the image tag}
volume="ma-ownership-$(uuidgen | tr '[:upper:]' '[:lower:]')"
owner=
contender=
cleanup() {
  if [[ -n "$contender" ]]; then docker rm -f "$contender" >/dev/null; fi
  if [[ -n "$owner" ]]; then docker rm -f "$owner" >/dev/null; fi
  docker volume rm "$volume" >/dev/null
}
docker volume create "$volume" >/dev/null
trap cleanup EXIT
run=(docker run --network none --tmpfs /data --mount "type=volume,source=$volume,target=/data/recordings" -e HOST=127.0.0.1 --entrypoint node)
start_owner() {
  owner=$("${run[@]}" -d "$image" dist/src/server/main.js)
  for attempt in {1..60}; do
    if [[ "$(docker logs "$owner" 2>&1)" == *'listening on port'* ]]; then return; fi
    sleep 0.2
  done
  docker logs "$owner" >&2
  exit 1
}
start_owner
contender=$("${run[@]}" -d "$image" dist/src/server/main.js)
for attempt in {1..60}; do
  status=$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$contender")
  if [[ "$status" == exited* ]]; then break; fi
  sleep 0.2
done
[[ "$status" == 'exited 1' && "$(docker logs "$contender" 2>&1)" == 'Storage ownership unavailable.'* ]]
docker kill "$owner" >/dev/null
docker rm "$owner" >/dev/null
owner=
start_owner
docker stop "$owner" >/dev/null
echo 'Separate PID namespaces and data roots, shared recordings volume and restart after SIGKILL passed.'
