#!/usr/bin/env bash
# Prepares a disposable host for the stock Desktop outage observation.
#
#   scripts/stock-outage/prepare.sh <empty scratch directory> [--verify-only]
#
# 1. Downloads the installer, its update manifest and the release metadata for the tag pinned in
#    baseline.json, and stops before installation unless verify-installer.mjs finds the file equal
#    to the recorded baseline and to both release records of that tag.
# 2. Fetches an unmodified checkout of the tag and stops unless it is the pinned commit.
#    --verify-only stops here, after both checks, without building or starting anything.
# 3. Builds an image and starts one container, both named for this run, with its own display,
#    network namespace, profile and signing key, then installs the checkout's dependencies at nice 10.
# The names and image ID go to <scratch>/run.env; teardown.sh <scratch> removes exactly those.
# Nothing touches the host's Desktop, ~/.t3 or credentials.
set -euo pipefail

scratch=${1:?usage: prepare.sh <empty scratch directory> [--verify-only]}
mode=${2:-}
# The image runs as UID 1000 and writes the bind-mounted checkout and evidence directories, which
# this script creates as the caller. Other UIDs cannot install dependencies or record evidence.
[ "$(id -u)" = 1000 ] || { echo "run prepare.sh as UID 1000; the container user is UID 1000 and must write $scratch" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
baseline=$here/baseline.json
field() { node -e 'const b = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(process.argv[2].split(".").reduce((v, k) => v[k], b))' "$baseline" "$1"; }
REPO=$(field repository) TAG=$(field tag) COMMIT=$(field commit) INSTALLER=$(field installer.name) MANIFEST=$(field manifest.name) VERSION=$(field manifest.version)
VP_VERSION=1.9.0

mkdir -p "$scratch"
[ -z "$(ls -A "$scratch")" ] || { echo "$scratch is not empty" >&2; exit 1; }
scratch=$(cd "$scratch" && pwd)
run=kiroshi-outage-$(date -u +%Y%m%d%H%M%S)-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')
mkdir -p "$scratch/download" "$scratch/image" "$scratch/evidence"/{logs,shots,frames} "$scratch/untrusted"
log() { printf '{"at":"%s","action":"%s"%s}\n' "$(date -u +%FT%T.%3NZ)" "$1" "${2:+,$2}" | tee -a "$scratch/evidence/logs/actions.jsonl"; }
log prepare-start "\"run\":\"$run\",\"tag\":\"$TAG\""

echo "== release files for $TAG"
curl -fsSL "https://api.github.com/repos/$REPO/releases/tags/$TAG" -o "$scratch/download/release.json"
for file in "$INSTALLER" "$MANIFEST" SHA256SUMS; do
  curl -fsSL -o "$scratch/download/$file" "https://github.com/$REPO/releases/download/$TAG/$file"
done
echo "SHA256SUMS lists only the server archives:"; sed 's/^/  /' "$scratch/download/SHA256SUMS"

echo "== installer verification against baseline.json and both release records (stops here on any difference)"
node "$here/verify-installer.mjs" --baseline "$baseline" --release "$scratch/download/release.json" \
  --manifest "$scratch/download/$MANIFEST" --file "$scratch/download/$INSTALLER" | tee "$scratch/evidence/logs/installer-verification.json"
log installer-verified

echo "== unmodified checkout of $TAG"
remote=$(git ls-remote "https://github.com/$REPO.git" "refs/tags/$TAG^{}" "refs/tags/$TAG" | awk 'NR==1 || /\^\{\}$/ {c=$1} END {print c}')
[ "$remote" = "$COMMIT" ] || { echo "$TAG resolves to $remote upstream, not $COMMIT" >&2; exit 1; }
git init -q "$scratch/src"
git -C "$scratch/src" remote add origin "https://github.com/$REPO.git"
git -C "$scratch/src" fetch -q --depth 1 origin "refs/tags/$TAG:refs/tags/$TAG"
git -C "$scratch/src" checkout -q "$TAG"
[ "$(git -C "$scratch/src" rev-parse HEAD)" = "$COMMIT" ] || { echo "$TAG checkout is not $COMMIT" >&2; exit 1; }
log checkout-verified "\"commit\":\"$COMMIT\""
if [ "$mode" = --verify-only ]; then echo "verified; --verify-only stops before building"; exit 0; fi

echo "== image $run:$VERSION"
docker inspect "$run" >/dev/null 2>&1 && { echo "container $run already exists" >&2; exit 1; }
cp "$here/Dockerfile" "$scratch/image/"
cp "$scratch/download/$INSTALLER" "$scratch/image/"
# The Vite+ installer is downloaded data: keep it apart, record its digest, and run it only inside the image build.
curl -fsSL https://vite.plus -o "$scratch/untrusted/vp-install.sh"
sha256sum "$scratch/untrusted/vp-install.sh" | tee "$scratch/evidence/logs/vp-installer.sha256"
cp "$scratch/untrusted/vp-install.sh" "$scratch/image/vp-install.sh"
nice -n 10 docker build -q -t "$run:$VERSION" --build-arg "VP_VERSION=$VP_VERSION" "$scratch/image"
image_id=$(docker image inspect --format '{{.Id}}' "$run:$VERSION")
printf 'RUN=%s\nCONTAINER=%s\nIMAGE=%s\nIMAGE_ID=%s\nSCRATCH=%s\n' "$run" "$run" "$run:$VERSION" "$image_id" "$scratch" >"$scratch/run.env"
log image-built "\"image\":\"$run:$VERSION\",\"id\":\"$image_id\""

echo "== container $run"
# seccomp=unconfined lets Chromium use its namespace sandbox; the default profile blocks user
# namespaces, and the .deb's setuid fallback fails on the space in "/opt/T3 Code (Beta)".
docker run -d --name "$run" --init --shm-size=2g --cpus=4 --memory=10g --security-opt seccomp=unconfined \
  -e TZ=UTC -v "$scratch/src:/work/t3code" -v "$scratch/evidence:/evidence" -v "$here/harness:/harness:ro" \
  "$run:$VERSION" sleep infinity
log container-started "\"container\":\"$run\""
docker exec -w /work/t3code "$run" bash -c \
  'git config --global --add safe.directory /work/t3code && npm_config_child_concurrency=2 nice -n 10 vp i >/evidence/logs/vp-install.log 2>&1 && echo "checkout changes after install: $(git status --porcelain | wc -l)"'
log dependencies-installed
echo "ready: container $run. Next: docker exec $run /harness/start-display.sh (see scripts/stock-outage/README.md)"
echo "remove with: scripts/stock-outage/teardown.sh $scratch"
