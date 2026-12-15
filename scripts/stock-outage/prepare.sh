#!/usr/bin/env bash
# Prepares a disposable host for the stock Desktop outage observation (task 31 of the kiroshi-mvp epic).
#
#   scripts/stock-outage/prepare.sh <empty scratch directory> [container name]
#
# 1. Downloads the official Desktop installer, its update manifest and the release metadata,
#    and stops before installation unless verify-installer.mjs accepts them.
# 2. Fetches an unmodified checkout of the tag and checks its commit.
# 3. Builds the image (Ubuntu 24.04, Xvfb, openbox, xdotool, ImageMagick, the verified .deb, Vite+ 1.9.0)
#    and starts one long-lived container with its own display, network namespace, profile and signing key.
# 4. Installs the checkout's dependencies inside the container at nice 10.
# Nothing touches the host's Desktop, ~/.t3 or credentials. Remove everything with:
#   docker rm -f <container>; docker image rm <container>:<version>; rm -rf <scratch directory>
set -euo pipefail

TAG=v0.1.16
VERSION=0.1.16
COMMIT=64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff
INSTALLER=T3-Code-0.1.16-amd64.deb
MANIFEST=latest-linux.yml
VP_VERSION=1.9.0

scratch=${1:?usage: prepare.sh <empty scratch directory> [container name]}
container=${2:-kiroshi-outage31}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$scratch"
[ -z "$(ls -A "$scratch")" ] || { echo "$scratch is not empty" >&2; exit 1; }
scratch=$(cd "$scratch" && pwd)
mkdir -p "$scratch/download" "$scratch/image" "$scratch/evidence"/{logs,shots,frames} "$scratch/untrusted"

echo "== release files"
curl -fsSL "https://api.github.com/repos/pingdotgg/t3code/releases/tags/$TAG" -o "$scratch/download/release.json"
for file in "$INSTALLER" "$MANIFEST" SHA256SUMS; do
  curl -fsSL -o "$scratch/download/$file" "https://github.com/pingdotgg/t3code/releases/download/$TAG/$file"
done
echo "SHA256SUMS lists only the server archives:"; sed 's/^/  /' "$scratch/download/SHA256SUMS"

echo "== installer verification (stops here on any mismatch)"
node "$here/verify-installer.mjs" --release "$scratch/download/release.json" --manifest "$scratch/download/$MANIFEST" \
  --file "$scratch/download/$INSTALLER" --version "$VERSION" | tee "$scratch/evidence/logs/installer-verification.json"

echo "== unmodified checkout of $TAG"
git init -q "$scratch/src"
git -C "$scratch/src" remote add origin https://github.com/pingdotgg/t3code.git
git -C "$scratch/src" fetch -q --depth 1 origin "refs/tags/$TAG:refs/tags/$TAG"
git -C "$scratch/src" checkout -q "$TAG"
[ "$(git -C "$scratch/src" rev-parse HEAD)" = "$COMMIT" ] || { echo "$TAG is not $COMMIT" >&2; exit 1; }

echo "== image"
cp "$here/Dockerfile" "$scratch/image/"
cp "$scratch/download/$INSTALLER" "$scratch/image/"
# The Vite+ installer is downloaded data: keep it apart, record its digest, and run it only inside the image build.
curl -fsSL https://vite.plus -o "$scratch/untrusted/vp-install.sh"
sha256sum "$scratch/untrusted/vp-install.sh" | tee "$scratch/evidence/logs/vp-installer.sha256"
cp "$scratch/untrusted/vp-install.sh" "$scratch/image/vp-install.sh"
nice -n 10 docker build -q -t "$container:$VERSION" --build-arg "VP_VERSION=$VP_VERSION" "$scratch/image"

echo "== container"
# seccomp=unconfined lets Chromium use its namespace sandbox; the default profile blocks user
# namespaces, and the .deb's setuid fallback fails on the space in "/opt/T3 Code (Beta)".
docker run -d --name "$container" --init --shm-size=2g --cpus=4 --memory=10g --security-opt seccomp=unconfined \
  -e TZ=UTC -v "$scratch/src:/work/t3code" -v "$scratch/evidence:/evidence" -v "$here/harness:/harness:ro" \
  "$container:$VERSION" sleep infinity
docker exec -w /work/t3code "$container" bash -c \
  'git config --global --add safe.directory /work/t3code && npm_config_child_concurrency=2 nice -n 10 vp i >/evidence/logs/vp-install.log 2>&1 && git status --porcelain | wc -l'
echo "ready: docker exec $container /harness/start-display.sh, then follow scripts/stock-outage/README.md"
