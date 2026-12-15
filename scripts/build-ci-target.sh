#!/usr/bin/env bash
set -euo pipefail

build=(docker buildx build --load)
if [[ -n "$CI_CONTEXT" ]]; then
  build+=(--build-context "ci=docker-image://$CI_CONTEXT")
fi

"${build[@]}" --target "$TARGET" --tag "meeting-assistant:ci-$TARGET" .
