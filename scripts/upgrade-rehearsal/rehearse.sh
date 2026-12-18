#!/bin/bash
# Runs the documented release routine for one release input, from release checks to live checks in
# its own unmodified Desktop, and records every step. Run it once per release with that release's
# input. See scripts/upgrade-rehearsal/README.md.
#
#   scripts/upgrade-rehearsal/rehearse.sh --input <release input> --work <new dir> \
#     [--prefix <name>] [--cpus <list>] [--workers <n>] [--port <first port>]
#
#   scripts/upgrade-rehearsal/rehearse.sh --input <release input> --work <dir of that run> \
#     --desktop-input <other release input> --desktop-work <dir of the other run> [--prefix <name>]
#
#   scripts/upgrade-rehearsal/rehearse.sh --input <release input> --work <dir of that run> \
#     --check <name> --build <build dir> [--prefix <name>] [-- <live-check options>]
#
# The first form needs Docker and a checkout with no uncommitted changes. It writes:
#   <work>/steps.tsv   one line per step: name, exit code, start and end (UTC)
#   <work>/versions-start.txt, versions-end.txt   tools, Kiroshi revision and Docker images
#   <work>/logs/       each step's output
#   <work>/downloads/  the verified Desktop and server downloads and desktop.json
#   <work>/stock, kiroshi, combined   the stock reference, base Kiroshi and the build with the
#                      synthetic sidebar and thread panel fixtures
#   <work>/live-empty, live-combined, sidebar-keyboard, sidebar-pointer, outage   evidence
# The second form runs the Kiroshi build of the first run in the other run's Desktop, where it
# must stay blocked and restore that Desktop's bundled frontend, into <work>/mismatch-<version>.
# The third form runs the live Desktop check of another build of the same input and revision in
# this run's Desktop, such as the known-good build after a refused upgrade, into <work>/<name>.
#
# It stops before installing anything when the release checks, the change set check or the
# download verification fail. It exits 0 only when every step passed.
set -uo pipefail

usage() { sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
input="" work="" prefix="kiroshi-rehearsal" cpus="" workers=2 port=19400 desktop_input="" desktop_work="" check="" build=""
while [ $# -gt 0 ]; do
  case "$1" in
    --input) input=$2; shift 2 ;;
    --work) work=$2; shift 2 ;;
    --prefix) prefix=$2; shift 2 ;;
    --cpus) cpus=$2; shift 2 ;;
    --workers) workers=$2; shift 2 ;;
    --port) port=$2; shift 2 ;;
    --desktop-input) desktop_input=$2; shift 2 ;;
    --desktop-work) desktop_work=$2; shift 2 ;;
    --check) check=$2; shift 2 ;;
    --build) build=$2; shift 2 ;;
    --) shift; break ;;
    -h|--help) usage ;;
    *) echo "Unknown option $1" >&2; usage ;;
  esac
done
[ -n "$input" ] && [ -n "$work" ] || usage

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root"
input=$(realpath "$input")
version=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version' "$input")
image="$prefix-desktop:$version"
# Container names carry the release, so runs of two releases with one prefix never collide.
run_name="$prefix-$version"
# Heavy commands run at low priority and, with --cpus, on the listed CPUs only.
pin=(nice -n 10)
docker_cpus=(--cpus=2)
if [ -n "$cpus" ]; then pin+=(taskset -c "$cpus"); docker_cpus+=(--cpuset-cpus="$cpus"); fi

record() { printf '%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$(date -u +%FT%TZ)" >> "$work/steps.tsv"; }
# Runs one step with its output in logs/<name>.log and records its exit code.
step() {
  local name=$1; shift
  local started; started=$(date -u +%FT%TZ)
  echo "==> $name" >&2
  "$@" > "$work/logs/$name.log" 2>&1
  local code=$?
  record "$name" "$code" "$started"
  echo "    exit $code" >&2
  return "$code"
}
versions() {
  {
    echo "date: $(date -u +%FT%TZ)"
    echo "kiroshi: $(git -C "$root" rev-parse HEAD)$(git -C "$root" status --porcelain --untracked-files=no | grep -q . && echo ' with uncommitted changes')"
    echo "input: ${input#"$root"/} sha256 $(sha256sum "$input" | cut -d' ' -f1)"
    echo "node: $(node --version)"
    echo "pnpm: $(pnpm --version)"
    echo "docker: $(docker version --format '{{.Server.Version}}')"
    echo "kernel: $(uname -sr)"
    if docker image inspect "$image" >/dev/null 2>&1; then
      echo "image: $image $(docker image inspect -f '{{.Id}}' "$image")"
      docker image inspect -f '{{range $k, $v := .Config.Labels}}{{$k}}={{$v}}{{"\n"}}{{end}}' "$image" | grep '^dev.kiroshi' | sed 's/^/  /'
    fi
  } > "$1"
}

# Starts unmodified Desktop with a fresh profile and waits for its window and both servers.
containers=()
cleanup() { for name in "${containers[@]}"; do docker rm -f "$name" >/dev/null 2>&1; done; }
trap cleanup EXIT
start_desktop() {
  local name=$1 image=$2 cdp=$3; shift 3
  docker rm -f "$name" >/dev/null 2>&1
  containers+=("$name")
  docker run -d --name "$name" "${docker_cpus[@]}" --shm-size=1g -p "127.0.0.1:$cdp:9223" "$@" "$image" nice -n 10 /harness/start.sh >/dev/null || return 1
  for _ in $(seq 90); do
    if docker exec "$name" curl -fsS --max-time 2 http://127.0.0.1:3790/.well-known/t3/environment >/dev/null 2>&1 \
      && docker exec "$name" curl -fsS --max-time 2 http://127.0.0.1:3773/.well-known/t3/environment >/dev/null 2>&1 \
      && curl -fsS --max-time 2 "http://127.0.0.1:$cdp/json/list" | grep -q '"url": *"t3code://app'; then return 0; fi
    sleep 1
  done
  echo "Desktop did not start in $name" >&2
  return 1
}
stop_desktop() { docker logs "$1" > "$2/container.log" 2>&1; docker rm -f "$1" >/dev/null; }

live() {
  local name=$1 build=$2 evidence=$3 cdp=$4; shift 4
  mkdir -m 0777 "$evidence"
  start_desktop "$name" "$image" "$cdp" -v "$build/source/apps/web/dist:/reference/dist:ro" \
    -v "$root/scripts/desktop-check:/harness:ro" -v "$evidence:/evidence" || return 1
  "${pin[@]}" node scripts/desktop-check/live-check.mjs --input "$input" --build "$build" \
    --desktop-record "$work/downloads/desktop.json" --image "$image" --container "$name" \
    --cdp "http://127.0.0.1:$cdp" --evidence "$evidence" "$@"
  local code=$?
  stop_desktop "$name" "$evidence"
  return "$code"
}

sidebar() {
  local activation=$1 cdp=$2
  local name="$run_name-sidebar-$activation" evidence="$work/sidebar-$activation"
  mkdir -m 0777 "$evidence"
  start_desktop "$name" "$image" "$cdp" -v "$work/stock/source/apps/web/dist:/stock:ro" \
    -v "$work/kiroshi/source/apps/web/dist:/empty:ro" -v "$work/combined/source/apps/web/dist:/fixture:ro" \
    -v "$root/scripts/desktop-check:/harness:ro" || return 1
  "${pin[@]}" node scripts/desktop-check/sidebar-check.mjs --input "$input" --activation "$activation" \
    --container "$name" --cdp "http://127.0.0.1:$cdp" --stock-build "$work/stock" \
    --empty-build "$work/kiroshi" --fixture-build "$work/combined" --evidence "$evidence"
  local code=$?
  stop_desktop "$name" "$evidence"
  return "$code"
}

if [ -n "$check" ]; then
  # One live check of another build in this run's Desktop.
  [ -n "$build" ] || usage
  work=$(realpath "$work")
  step "$check" live "$run_name-$check" "$(realpath "$build")" "$work/$check" "$port" "$@"
  exit $?
fi

if [ -n "$desktop_input" ]; then
  # Mismatch: this run's Kiroshi build in the other release's Desktop.
  [ -n "$desktop_work" ] || usage
  desktop_input=$(realpath "$desktop_input")
  other=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version' "$desktop_input")
  other_image="$prefix-desktop:$other"
  name="$prefix-mismatch-$version-in-$other"
  evidence="$work/mismatch-$other"
  mkdir -m 0777 "$evidence"
  started=$(date -u +%FT%TZ)
  start_desktop "$name" "$other_image" "$port" -v "$work/kiroshi/source/apps/web/dist:/reference/dist:ro" \
    -v "$root/scripts/desktop-check:/harness:ro" -v "$evidence:/evidence" \
    && "${pin[@]}" node scripts/desktop-check/live-check.mjs --input "$input" --build "$work/kiroshi" \
      --desktop-input "$desktop_input" --desktop-record "$desktop_work/downloads/desktop.json" \
      --image "$other_image" --container "$name" --cdp "http://127.0.0.1:$port" --evidence "$evidence" \
      > "$work/logs/mismatch-$other.log" 2>&1
  code=$?
  stop_desktop "$name" "$evidence"
  record "mismatch-$other" "$code" "$started"
  exit "$code"
fi

if [ -e "$work" ] && [ -n "$(ls -A "$work")" ]; then echo "$work is not empty" >&2; exit 2; fi
if git -C "$root" status --porcelain --untracked-files=no | grep -q .; then echo "The checkout has uncommitted changes" >&2; exit 2; fi
mkdir -p "$work/logs"
work=$(realpath "$work")
versions "$work/versions-start.txt"

# Release checks, the change set and the downloads, before anything is installed.
step check-release node scripts/stock-reference.mjs check --input "$input" || exit 3
step check-change-set node scripts/kiroshi-build.mjs check --input "$input" || exit 4
step verify-downloads node scripts/stock-reference.mjs desktop --input "$input" --out "$work/downloads" || exit 3
desktop_asset=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).assets.find((a) => a.kind === "desktop").name' "$work/downloads/desktop.json")
desktop_sha256=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).assets.find((a) => a.kind === "desktop").local.sha256' "$work/downloads/desktop.json")
server_asset=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).assets.find((a) => a.kind === "server").name' "$work/downloads/desktop.json")
server_sha256=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).assets.find((a) => a.kind === "server").local.sha256' "$work/downloads/desktop.json")
step desktop-image "${pin[@]}" docker build -f scripts/desktop-check/Dockerfile --build-arg "RELEASE_VERSION=$version" \
  --build-arg "DESKTOP_ASSET=$desktop_asset" --build-arg "DESKTOP_SHA256=$desktop_sha256" \
  --build-arg "SERVER_ASSET=$server_asset" --build-arg "SERVER_SHA256=$server_sha256" \
  -t "$image" "$work/downloads" || exit 1

# The same build command for the stock reference, base Kiroshi and the synthetic fixtures.
store="$work/pnpm-store"
step stock-build "${pin[@]}" node scripts/stock-reference.mjs build --input "$input" --out "$work/stock" --workers "$workers" --store "$store" || exit 1
step kiroshi-build "${pin[@]}" node scripts/kiroshi-build.mjs build --input "$input" --out "$work/kiroshi" --stock "$work/stock" --workers "$workers" --store "$store" || exit 1
step combined-build "${pin[@]}" node scripts/kiroshi-build.mjs build --input "$input" --change-set derivation/fixtures/combined-change-set.mjs --out "$work/combined" --workers "$workers" --store "$store" || exit 1

# Live checks, each in a fresh container and profile with automatic updates off.
failed=0
step live-empty live "$run_name-live-empty" "$work/kiroshi" "$work/live-empty" "$port" --thread-panels empty || failed=1
step live-combined live "$run_name-live-combined" "$work/combined" "$work/live-combined" "$((port + 1))" --thread-panels combined || failed=1
step sidebar-keyboard sidebar keyboard "$((port + 2))" || failed=1
step sidebar-pointer sidebar pointer "$((port + 3))" || failed=1
server_archive="$work/downloads/$server_asset"
step outage "${pin[@]}" node scripts/outage-check/outage-check.mjs --input "$input" --kiroshi "$work/kiroshi" --stock "$work/stock" \
  --server-archive "$server_archive" --out "$work/outage" --runs 3 --container "$run_name-outage" --port "$((port + 4))" \
  --image "$prefix-outage-server:$version" || failed=1

versions "$work/versions-end.txt"
exit "$failed"
