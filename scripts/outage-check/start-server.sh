#!/usr/bin/env bash
# Runs inside the outage check's server container. Creates a synthetic Git project, registers the
# stock Replay agent from the mounted upstream checkout, starts the unmodified T3 Code server and
# adds the project and one replayed thread through the t3 CLI. Everything is synthetic.
set -euo pipefail
base=/home/node/t3home
project=/home/node/project
mkdir -p "$base/userdata" "$project/src" "$project/docs"
cat >"$base/userdata/settings.json" <<JSON
{"providerInstances": {"devReplay": {"displayName": "Replay (dev)", "driver": "acpRegistry",
  "config": {"source": "local", "commandPath": "$(command -v node)", "commandArgs": ["/work/t3code/apps/server/scripts/dev-replay-agent.ts"]}}}}
JSON
printf '# Synthetic project\n\nNo real data. Used by the Kiroshi outage check.\n' >"$project/README.md"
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
git -C "$project" init -q -b main
git -C "$project" -c user.email=synthetic@example.invalid -c user.name=synthetic add -A
git -C "$project" -c user.email=synthetic@example.invalid -c user.name=synthetic commit -qm "Synthetic start"
printf 'export const farewell = "goodbye";\n' >>"$project/src/greeting.ts"
/t3/t3 serve --mode web --host 0.0.0.0 --port 3773 --base-dir "$base" --no-browser "$project" >/home/node/server.log 2>&1 &
for _ in $(seq 120); do grep -q "server is ready" /home/node/server.log && break; sleep 0.5; done
grep -q "server is ready" /home/node/server.log || { cat /home/node/server.log >&2; exit 1; }
/t3/t3 project add "$project" --title "Synthetic project" --base-dir "$base"
# The Replay agent's default model plays its UI showcase transcript.
for attempt in $(seq 30); do
  if /t3/t3 thread start "$project" "Show the synthetic project" --title "Synthetic thread" --provider devReplay --model default --wait --base-dir "$base" >/home/node/thread.log 2>&1; then break; fi
  [ "$attempt" = 30 ] && { cat /home/node/thread.log >&2; exit 1; }
  sleep 1
done
echo "outage-check server ready"
wait
