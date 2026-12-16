#!/usr/bin/env bash
# The observation trials, each with its own setup and four-item checks. Run inside the container:
#   trials.sh first-run
#   trials.sh bundled-reload <label>           bundled Reload, then Force Reload
#   trials.sh bundled-quit <label>             quit control with only the bundled frontend
#   trials.sh switch-signed <label>            build a state on the bundled frontend, select the signed
#                                              dev URL and check the same state there
#   trials.sh outage-window <label>            use the loaded window with only the dev server stopped,
#                                              ending with a first visit to Settings and a restart
#   trials.sh outage-reload <label> <0|1>      outage, View → Reload (0) or Force Reload (1), restart
#   trials.sh return-bundled <label> <use-bundled|restore>
#                                              outage, Reload, a return to the bundled frontend, reselect
#   trials.sh quit-signed <label>              outage, Reload, File → Quit, relaunch while down, reselect
#   trials.sh clear-cache-relaunch <label>     quit, remove the code cache, relaunch on the saved source,
#                                              check readiness; the recorded setup before V2
#   trials.sh reselect <label>                 only the reselect step, when a trial stopped before it
#   trials.sh hang <label>                     after app-not-ready: record the hang, then the code-cache
#                                              intervention (set aside, restore, remove), each relaunch checked
# Each trial writes trial-start and trial-end to actions.jsonl; check results go to state-checks.jsonl.
# A trial stops at the first failed step, so a missing or failed check is never reported as a pass.
set -euo pipefail
. /harness/lib.sh
URL=http://127.0.0.1:5733

trial_start() { act trial-start "trial=$1" "label=${2:-}"; }
trial_end() { act trial-end "trial=$1" "label=${2:-}"; }
shot() { /harness/shot.sh "$1" >/dev/null; }
wait_title() { # wait_title <title> <seconds>
  for _ in $(seq $(( $2 * 4 ))); do
    [ "$(cdp_eval 'document.title' 2>/dev/null | jq -r . 2>/dev/null)" = "$1" ] && { act page-title "title=$1"; return 0; }
    sleep 0.25
  done
  act page-title-timeout "expected=$1"; return 1
}
saved_source() { act saved-source "server=$(jq -r '.customFrontend.server // "none"' "$HOME/.t3/userdata/desktop-settings.json")"; }
dev_frontend() { act frontend-in-window "devFrontend=$(cdp_eval '!!document.querySelector("script[src*=\"@vite/client\"]")')"; }
outage_then_reload() { # <label>
  /harness/vite.sh stop >/dev/null
  /harness/check-state.sh "$1-outage-before-reload" "$1" >/dev/null
  /harness/menu.sh 0 "$1-reload-menu" >/dev/null
  wait_title "Custom frontend unavailable" 15
  shot "$1-unavailable"
}
pick_signed() { # <label>; the picker shows the saved address or nothing
  local opened=false
  for attempt in 1 2 3; do
    /harness/menu.sh 3 "$1-use-custom-menu-$attempt" >/dev/null
    for _ in $(seq 20); do cdp_eval 'location.href' "data:text/html" >/dev/null 2>&1 && { opened=true; break; }; sleep 0.25; done
    [ "$opened" = true ] && break
    act picker-not-open "attempt=$attempt"; xdotool key Escape Escape Escape; sleep 1
  done
  [ "$opened" = true ] || { echo "the custom frontend picker did not open" >&2; return 1; }
  local value; value=$(cdp_eval 'document.querySelector("#source")?.value ?? null' "data:text/html" | jq -r .)
  act picker-opened "prefilled=$value"
  shot "$1-picker"
  [ "$value" = "$URL" ] || { xdotool type --delay 30 "$URL"; act picker-typed "value=$URL"; }
  act picker-confirm; xdotool key Return
}

case "$1" in
  first-run)
    trial_start first-run
    /harness/start-display.sh
    T3_EXTRA_ARGS=--remote-debugging-port=9222 /harness/start-desktop.sh
    for _ in $(seq 60); do cdp_eval 'document.title' >/dev/null 2>&1 && break; sleep 0.5; done
    /harness/ui.sh max; /harness/watch.sh start
    /harness/ui.sh clicktext "Skip for now"; sleep 2.5
    /harness/ui.sh clicktext "Start without an agent"; sleep 3
    /harness/setup-profile.sh
    trial_end first-run ;;

  bundled-reload)
    trial_start bundled-reload "$2"
    /harness/state.sh "$2"; shot "$2-before"
    /harness/menu.sh 0 "$2-reload-menu" >/dev/null
    /harness/wait-app.sh "$2-after-reload" 60; /harness/check-state.sh "$2-after-reload" "$2" --require; shot "$2-after-reload"
    /harness/menu.sh 1 "$2-force-reload-menu" >/dev/null
    /harness/wait-app.sh "$2-after-force-reload" 60; /harness/check-state.sh "$2-after-force-reload" "$2" --require; shot "$2-after-force-reload"
    open_thread "Synthetic approval request $2"; shot "$2-approval-card"; open_thread "Synthetic stream $2"
    trial_end bundled-reload "$2" ;;

  bundled-quit)
    trial_start bundled-quit "$2"
    /harness/state.sh "$2"; shot "$2-before"
    /harness/quit.sh
    T3_EXTRA_ARGS=--remote-debugging-port=9222 /harness/start-desktop.sh; sleep 3; /harness/ui.sh max >/dev/null
    /harness/wait-app.sh "$2-after-relaunch" 90; shot "$2-after-relaunch"
    /harness/check-state.sh "$2-after-relaunch" "$2" --navigate; shot "$2-after-relaunch-stream"
    trial_end bundled-quit "$2" ;;

  switch-signed)
    trial_start switch-signed "$2"
    /harness/state.sh "$2"; shot "$2-bundled-before"
    /harness/vite.sh start vite-switch
    pick_signed "$2-switch"
    /harness/wait-app.sh "$2-signed-loaded" 120; dev_frontend
    key=$(jq -r '.customFrontend.publicKey' "$HOME/.t3/userdata/desktop-settings.json")
    act fingerprint "desktopSavedKey=$(printf '%s' "$key" | sha256sum | cut -c1-24 | sed 's/.\{4\}/& /g;s/ $//')" "viteLog=$(grep -ah 'Frontend fingerprint' /evidence/logs/vite-*.log | tail -1 | sed 's/.*fingerprint //')"
    /harness/check-state.sh "$2-signed-loaded" "$2" --navigate; shot "$2-signed-loaded"
    trial_end switch-signed "$2" ;;

  outage-window)
    l=$2
    trial_start outage-window "$l"
    /harness/state.sh approval "$l-X"
    /harness/state.sh "$l"; shot "$l-before"
    /harness/vite.sh stop
    act backend-status "http=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3773/)"
    sleep 5; /harness/check-state.sh "$l-outage-loaded" "$l" --require; shot "$l-outage-loaded"
    compose " plus outage text"; act draft-typed "draft=Unsent draft $l keep me plus outage text"
    open_thread "Synthetic approval request $l-X"; shot "$l-outage-approval-card"
    /harness/ui.sh clicktext "Approve"
    for _ in $(seq 40); do [ "$(backend_thread "Synthetic approval request $l-X" | jq -r .status)" = completed ] && break; sleep 0.5; done
    act approval-settled "thread=Synthetic approval request $l-X" "status=$(backend_thread "Synthetic approval request $l-X" | jq -r .status)"; shot "$l-outage-approved"
    /harness/ui.sh click '[aria-label="New thread"]' >/dev/null; sleep 1.5
    compose "Synthetic outage send $l"; act send "thread=Synthetic outage send $l" >/dev/null; xdotool key Return
    for _ in $(seq 40); do [ "$(backend_thread "Synthetic outage send $l" | jq -r .status)" = running ] && break; sleep 0.5; done
    act new-thread-started "status=$(backend_thread "Synthetic outage send $l" | jq -r .status)"; shot "$l-outage-sent"
    open_thread "Synthetic stream $l"
    DRAFT="Unsent draft $l keep me plus outage text" /harness/check-state.sh "$l-outage-after-use" "$l"
    /harness/ui.sh click '[aria-label="Settings"]'
    wait_title "Custom frontend unavailable" 15; shot "$l-settings-unavailable"
    /harness/ui.sh clicktext "Try again"; sleep 2
    act after-try-again "title=$(cdp_eval 'document.title' | jq -r .)"
    /harness/check-state.sh "$l-unavailable" "$l"
    /harness/vite.sh start vite-restart-$l
    /harness/wait-app.sh "$l-after-restart" 120; shot "$l-after-restart"
    DRAFT="Unsent draft $l keep me plus outage text" /harness/check-state.sh "$l-after-restart" "$l" --navigate; shot "$l-after-restart-stream"
    trial_end outage-window "$l" ;;

  outage-reload)
    l=$2 item=$3
    trial_start "outage-reload-$item" "$l"
    /harness/state.sh "$l"; shot "$l-before"
    /harness/vite.sh stop >/dev/null
    /harness/check-state.sh "$l-outage-before-reload" "$l" --require
    /harness/menu.sh "$item" "$l-reload-menu" >/dev/null
    wait_title "Custom frontend unavailable" 15; shot "$l-unavailable"
    /harness/menu.sh peek "$l-unavailable-view-menu"
    /harness/check-state.sh "$l-unavailable" "$l"
    /harness/vite.sh start "vite-restart-$l"
    /harness/wait-app.sh "$l-after-restart" 120; shot "$l-after-restart"
    /harness/check-state.sh "$l-after-restart" "$l" --navigate
    trial_end "outage-reload-$item" "$l" ;;

  return-bundled)
    l=$2 how=$3
    trial_start "return-$how" "$l"
    /harness/state.sh "$l"; shot "$l-before"
    outage_then_reload "$l"
    if [ "$how" = use-bundled ]; then /harness/ui.sh clicktext "Use bundled frontend"; else /harness/menu.sh 4 "$l-restore-menu" >/dev/null; fi
    /harness/wait-app.sh "$l-after-$how" 60; dev_frontend; saved_source
    /harness/check-state.sh "$l-after-$how" "$l"; shot "$l-after-$how"
    /harness/vite.sh start "vite-reselect-$l"
    pick_signed "$l-reselect"
    /harness/wait-app.sh "$l-reselected" 120; dev_frontend
    /harness/check-state.sh "$l-reselected" "$l" --navigate; shot "$l-reselected"
    trial_end "return-$how" "$l" ;;

  quit-signed)
    l=$2
    trial_start quit-signed "$l"
    /harness/state.sh "$l"; shot "$l-before"
    outage_then_reload "$l"
    /harness/quit.sh
    T3_EXTRA_ARGS=--remote-debugging-port=9222 /harness/start-desktop.sh; sleep 3; /harness/ui.sh max >/dev/null
    /harness/wait-app.sh "$l-relaunch-service-down" 90; dev_frontend; saved_source; shot "$l-relaunch"
    /harness/menu.sh peek "$l-relaunch-view-menu"
    /harness/check-state.sh "$l-relaunch" "$l" --navigate
    /harness/vite.sh start "vite-after-quit-$l"
    sleep 20; dev_frontend; shot "$l-service-back-20s"
    pick_signed "$l-reselect"
    /harness/wait-app.sh "$l-reselected" 120; dev_frontend
    /harness/check-state.sh "$l-reselected" "$l" --navigate; shot "$l-reselected"
    trial_end quit-signed "$l" ;;

  clear-cache-relaunch)
    # The setup recorded before return-bundled V2: quit, remove the code cache with Desktop
    # stopped, relaunch on the saved source and check DOM readiness. <label> names the next trial.
    l=$2
    act note "text=Before $l: quit, remove the profile Code Cache, relaunch on the saved source"
    /harness/quit.sh
    /harness/code-cache.sh remove
    T3_EXTRA_ARGS=--remote-debugging-port=9222 /harness/start-desktop.sh; sleep 3
    /harness/wait-app.sh "$l-pre-relaunch" 120; dev_frontend; saved_source ;;

  reselect)
    # Finish a trial whose reselect step did not run: <label>; the service must already be up.
    l=$2
    trial_start reselect "$l"
    pick_signed "$l-reselect"
    /harness/wait-app.sh "$l-reselected" 120; dev_frontend
    /harness/check-state.sh "$l-reselected" "$l" --navigate; shot "$l-reselected"
    trial_end reselect "$l" ;;

  hang)
    l=$2
    trial_start hang "$l"
    shot "$l-hang"; timeout 40 node /harness/cdp-renderer-check.mjs | tee -a /evidence/logs/renderer-check.log || true
    /harness/check-state.sh "$l-hang" "$l"
    /harness/quit.sh
    /harness/code-cache.sh set-aside "$l"
    for step in without-cache restored-cache removed-again; do
      case $step in restored-cache) /harness/code-cache.sh restore "$l" ;; removed-again) /harness/code-cache.sh remove ;; esac
      T3_EXTRA_ARGS=--remote-debugging-port=9222 /harness/start-desktop.sh; sleep 3; /harness/ui.sh max >/dev/null 2>&1 || true
      /harness/wait-app.sh "$l-$step" 90 || true; shot "$l-$step"
      [ "$step" = removed-again ] && break
      /harness/quit.sh
    done
    dev_frontend; /harness/check-state.sh "$l-after-intervention" "$l" --navigate
    trial_end hang "$l" ;;

  *) sed -n '2,17p' "$0"; exit 2 ;;
esac
