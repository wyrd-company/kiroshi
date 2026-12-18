# Worker limits and crash-recovery check

`verify.mjs` proves Kiroshi's disposable worker runtime boundary end to end with bounded synthetic fixtures only (never against a live target or live installed plugins):

- **Rust WebAssembly interoperability**: compiles a real `wasm32-unknown-unknown` backend fixture with `--max-memory=2097152`, verifies contract validation accepts it and rejects missing or over-limit memory maximums, and confirms identical Unicode host-operation results between Rust Wasm and JavaScript.
- **Crash points on both roles**: spawns real Controller and Agent owner subprocesses and sends OS `SIGKILL` between `starting` and `running` commits (`not_loaded`/`not_started`), after `running` before module delivery followed by a second real restarted owner OS process `SIGKILL` before acknowledgement (`progress: "unknown"` preserved across distinct owner PIDs), and during an active Wasm busy loop (watchdog terminates worker within 1s).
- **External effects and caller isolation**: verifies cancellation ends the local wait, preserves acknowledged external writes as `completed`, reports unacknowledged in-flight external writes as `unconfirmed` without replay, and keeps unrelated callers on Controller and Agent responsive during hostile JS and Wasm loops with complete cleanup.
- **Unmodified Desktop stock UI responsiveness** (optional `--kiroshi` + `--image`): runs the Kiroshi service and Controller `WorkerHost` inside an isolated Desktop container network namespace without Kiroshi sign-in, proves unmodified T3 Code Desktop stock work (route, draft, running turn, pending approval and live terminal input) remains responsive while hostile JS and Wasm workers spin on the Controller, and captures before, during and after screenshots.

## Run

Run without Desktop (bounded local verification, ~5 seconds):

```sh
node scripts/worker-check/verify.mjs --out /tmp/worker-check-out
```

Run with unmodified Desktop stock UI responsiveness proof (take the workspace Desktop lock):

```sh
flock -x /workspace/t3code/kiroshi node scripts/worker-check/verify.mjs \
  --out /tmp/worker-check-out \
  --kiroshi <verified Kiroshi v0.1.16 build> \
  --image <verified signed-check v0.1.16 image>
```
