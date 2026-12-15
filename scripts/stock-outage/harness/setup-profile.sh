#!/usr/bin/env bash
# Create the synthetic project and register the stock Replay (dev) ACP agent from the v0.1.16 checkout.
set -euo pipefail
export PATH=$HOME/.local/bin:$PATH
project=$HOME/project
if [ ! -d "$project/.git" ]; then
  mkdir -p "$project/src"
  printf '# Synthetic outage project\n\nNo real data. Used to observe stock Desktop during a frontend outage.\n' >"$project/README.md"
  printf 'export const greeting = "hello";\n' >"$project/src/greeting.ts"
  git -C "$project" init -q -b main
  git -C "$project" -c user.email=synthetic@example.invalid -c user.name=synthetic add -A
  git -C "$project" -c user.email=synthetic@example.invalid -c user.name=synthetic commit -qm "synthetic start"
fi
node=$(ls -d $HOME/.local/share/vite-plus/js_runtime/node/26.*/bin/node | sort -V | tail -1)
settings=$HOME/.t3/userdata/settings.json
python3 - "$settings" "$node" <<'PY'
import json, os, sys
path, node = sys.argv[1], sys.argv[2]
data = json.load(open(path)) if os.path.exists(path) else {}
data.setdefault("providerInstances", {})["devReplay"] = {
    "displayName": "Replay (dev)",
    "driver": "acpRegistry",
    "config": {"source": "local", "commandPath": node,
               "commandArgs": ["/work/t3code/apps/server/scripts/dev-replay-agent.ts"]},
}
tmp = path + ".tmp"
json.dump(data, open(tmp, "w"), indent=2)
os.replace(tmp, path)
PY
cat "$settings"
