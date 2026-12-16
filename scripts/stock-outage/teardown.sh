#!/usr/bin/env bash
# Removes exactly what prepare.sh created for one run: teardown.sh <scratch directory>
# Reads <scratch>/run.env and removes that container, then that image only if its ID still matches,
# then the scratch directory. Safe to run twice.
set -uo pipefail
scratch=${1:?usage: teardown.sh <scratch directory>}
if [ -f "$scratch/run.env" ]; then
  # shellcheck disable=SC1091
  . "$scratch/run.env"
  docker rm -f "$CONTAINER" >/dev/null 2>&1 && echo "removed container $CONTAINER"
  if [ "$(docker image inspect --format '{{.Id}}' "$IMAGE" 2>/dev/null)" = "$IMAGE_ID" ]; then
    docker image rm "$IMAGE" >/dev/null && echo "removed image $IMAGE ($IMAGE_ID)"
  else
    echo "image $IMAGE is gone or no longer $IMAGE_ID; left alone"
  fi
fi
# The container wrote some files as its own user; remove them through a throwaway container if needed.
rm -rf "$scratch" 2>/dev/null || docker run --rm -v "$(dirname "$scratch"):/parent" ubuntu:24.04 rm -rf "/parent/$(basename "$scratch")"
[ -e "$scratch" ] && { echo "could not remove $scratch" >&2; exit 1; }
echo "removed $scratch"
