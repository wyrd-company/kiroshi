#!/usr/bin/env bash
# Runs inside the outage check's server container. Creates synthetic Git projects, registers the
# stock Replay agent from the mounted upstream checkout, starts two unmodified T3 Code servers, the
# second linked from the first, adds a project and a replayed thread to each through the t3 CLI,
# serves a page for the browser preview, and writes the ids the check needs to
# /home/node/fixtures.json. Everything is synthetic.
set -euo pipefail
t3=/opt/t3/t3
# The server browser runs Chrome without its sandbox: the container cannot create the user
# namespaces it needs. The container is disposable and the page it opens is synthetic.
export T3CODE_SERVER_BROWSER_SANDBOX=0

make_project() {
  local project=$1 title=$2
  mkdir -p "$project/src" "$project/docs"
  printf '# %s\n\nNo real data. Used by the Kiroshi outage check.\n' "$title" >"$project/README.md"
  printf 'export const greeting = "hello";\n' >"$project/src/greeting.ts"
  printf 'name,value\nalpha,1\nbeta,2\n' >"$project/docs/table.csv"
  # A one-page PDF and a small PNG, so the PDF and image previews have something to show.
  cat >"$project/docs/sample.pdf" <<'PDF'
%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 55>>stream
BT /F1 18 Tf 24 72 Td (Synthetic PDF for Kiroshi) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
PDF
  printf 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAApklEQVR42mMQE5NiAOIIIL4MxP+JxJehehhgmv+TiSMYSLQZwyUMFGgGYwwDFBRU/mdm5vwPCYkA8yUlZf+npWWCxRwcnAkbYGRk+v/Ll6//9+7dB9a8evVaMP/AgUNgw4k2AKSBkGa8BsAwPs1EGVBX10haIMIMuHr12v+LFy+D2eXlVaQbAApEbW19goYQjEaQISA+CBMVC+QkJIqTMsWZiaLsDABEA4MNxDpmUgAAAABJRU5ErkJggg==' | base64 -d >"$project/docs/mark.png"
  printf 'flowchart LR\n  Stock --> Kiroshi\n' >"$project/docs/diagram.mmd"
  # A small SQLite database, which the stock app previews with its binary viewer.
  node -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("CREATE TABLE items (name TEXT); INSERT INTO items VALUES (\x27alpha-row\x27);"); db.close();' "$project/docs/sample.db"
  git -C "$project" init -q -b main
  git -C "$project" -c user.email=synthetic@example.invalid -c user.name=synthetic add -A
  git -C "$project" -c user.email=synthetic@example.invalid -c user.name=synthetic commit -qm "Synthetic start"
  # An uncommitted change, so the diff panel has a file to show.
  printf 'export const farewell = "goodbye";\n' >>"$project/src/greeting.ts"
}

start_server() {
  local base=$1 project=$2 port=$3 log=$4
  mkdir -p "$base/userdata"
  cat >"$base/userdata/settings.json" <<JSON
{"providerInstances": {"devReplay": {"displayName": "Replay (dev)", "driver": "acpRegistry",
  "config": {"source": "local", "commandPath": "$(command -v node)", "commandArgs": ["/work/t3code/apps/server/scripts/dev-replay-agent.ts"]}}}}
JSON
  "$t3" serve --mode web --host 0.0.0.0 --port "$port" --base-dir "$base" --no-browser "$project" >"$log" 2>&1 &
  for _ in $(seq 120); do grep -q "server is ready" "$log" && return 0; sleep 0.5; done
  cat "$log" >&2
  return 1
}

add_project_and_thread() {
  local base=$1 project=$2 title=$3
  "$t3" project add "$project" --title "$title" --base-dir "$base" >/dev/null
  # The Replay agent plays its UI showcase transcript. Until the server has asked the agent for its
  # scenarios it advertises only the default model, which plays the same transcript.
  for attempt in $(seq 30); do
    for model in showcase default; do
      if "$t3" thread start "$project" "Show the synthetic project" --title "Synthetic thread" --provider devReplay --model "$model" --wait --base-dir "$base" >"$base/thread.log" 2>&1; then return 0; fi
    done
    [ "$attempt" = 30 ] && { cat "$base/thread.log" >&2; return 1; }
    sleep 1
  done
}

primary=/home/node/t3home
linked=/home/node/linked-home
make_project /home/node/project "Synthetic project"
make_project /home/node/linked-project "Linked project"
start_server "$primary" /home/node/project 3773 /home/node/server.log
start_server "$linked" /home/node/linked-project 3790 /home/node/linked-server.log
add_project_and_thread "$primary" /home/node/project "Synthetic project"
add_project_and_thread "$linked" /home/node/linked-project "Linked project"
"$t3" environment name linked-synthetic --base-dir "$linked" >/dev/null
code=$("$t3" pair --ttl 5m --base-dir "$linked" 2>/dev/null | sed -n 's/^Token: //p')
"$t3" environment link http://127.0.0.1:3790 --pairing-code "$code" --access full-access --base-dir "$primary" >/home/node/link.log 2>&1

# The page the browser preview opens.
mkdir -p /home/node/preview
printf '<!doctype html><title>Synthetic preview</title><h1 id="synthetic-preview">Synthetic preview page</h1>\n' >/home/node/preview/index.html
# Each request is logged, so the check can see the server browser load the page.
node -e 'const fs = require("node:fs"); require("node:http").createServer((q, r) => { fs.appendFileSync("/home/node/preview/requests.log", `${q.url}\n`); r.end(fs.readFileSync("/home/node/preview/index.html")); }).listen(8000, "127.0.0.1")' &

node - "$primary" "$linked" >/home/node/fixtures.json <<'JS'
const { execFileSync } = require("node:child_process");
const [primary, linked] = process.argv.slice(2);
const t3 = (...args) => execFileSync("/opt/t3/t3", args, { encoding: "utf8" });
const environment = (port) => JSON.parse(execFileSync("node", ["-e", `fetch("http://127.0.0.1:${port}/.well-known/t3/environment").then(r=>r.text()).then(t=>process.stdout.write(t))`], { encoding: "utf8" }));
const thread = (base, project) => JSON.parse(t3("thread", "list", "--project", project, "--json", "--base-dir", base)).find((entry) => entry.title === "Synthetic thread");
const one = environment(3773);
const two = environment(3790);
const first = thread(primary, "/home/node/project");
const second = thread(linked, "/home/node/linked-project");
process.stdout.write(JSON.stringify({
  primary: { environmentId: one.environmentId, serverVersion: one.serverVersion, projectId: first.projectId, threadId: first.threadId },
  linked: { environmentId: two.environmentId, serverVersion: two.serverVersion, projectId: second.projectId, threadId: second.threadId },
  links: t3("environment", "list", "--base-dir", primary),
  previewUrl: "http://127.0.0.1:8000/",
}));
JS
echo "outage-check server ready"
wait
