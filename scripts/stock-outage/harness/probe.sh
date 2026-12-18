#!/usr/bin/env bash
# One observation of the four tracked items plus backend reachability: probe.sh <tag>
set -uo pipefail
. /harness/lib.sh
tag=$1
state=$(cdp_eval '(() => {
  const composer = document.querySelector("[contenteditable=true], textarea");
  const rows = [...document.querySelectorAll("[aria-label]")].map(e => e.getAttribute("aria-label")).filter(l => /^Synthetic /.test(l));
  const text = document.body ? document.body.innerText : "";
  const steps = (text.match(/Step \d+:/g) || []);
  return {
    href: location.href,
    title: document.title,
    composer: composer ? (composer.value ?? composer.innerText).trim() : null,
    threadRows: [...new Set(rows)],
    working: /Working for \d+/.test(text) ? text.match(/Working for [^\n]+/)[0] : null,
    lastStep: steps.length ? steps[steps.length - 1] : null,
    approvalCard: /Command approval/.test(text),
    unavailable: /unavailable|Try again|Use bundled frontend/i.test(text) ? text.replace(/\s+/g, " ").slice(0, 300) : null,
  };
})()' 2>/dev/null || echo null)
backend=$(curl -s -o /dev/null -w '%{http_code} %{time_total}s' http://127.0.0.1:3773/ 2>&1)
vite=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:5733/ 2>/dev/null || true)
jq -n --arg tag "$tag" --arg at "$(date -u +%FT%T.%3NZ)" --argjson page "${state:-null}" --arg backend "$backend" --arg vite "$vite" \
  '{tag:$tag, at:$at, backend:$backend, vite:$vite, page:$page}' | tee -a /evidence/logs/probes.jsonl
