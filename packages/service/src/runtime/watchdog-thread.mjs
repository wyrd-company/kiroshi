// Watchdog thread running inside a disposable worker process.
// Runs on its own dedicated libuv event loop inside a Worker thread, monitoring the lifeline pipe
// (fd 3) whose peer end only the owning Controller or Agent holds. Even when the worker's main
// thread is stuck in an unyielding JavaScript or WebAssembly infinite loop, the watchdog thread's
// event loop wakes immediately when the lifeline closes and sends SIGKILL to the whole process.
// Because it uses epoll/kqueue rather than a blocking C readSync call, clean `process.exit(0)`
// shutdown also completes immediately without hanging.
import { Socket } from "node:net";
import { parentPort, workerData } from "node:worker_threads";

const fd = workerData?.fd ?? 3;
let disarmed = false;

function killSelf() {
  if (disarmed) return;
  try {
    process.kill(process.pid, "SIGKILL");
  } catch {
    process.exit(1);
  }
}

parentPort?.on("message", (msg) => {
  if (msg === "disarm") {
    disarmed = true;
    lifeline.destroy();
    process.exit(0);
  }
});

let lifeline;
try {
  lifeline = new Socket({ fd, readable: true, writable: false });
} catch {
  killSelf();
}

lifeline.on("data", () => {
  // Owner never writes data during normal life; ignore any stray bytes.
});
lifeline.once("end", killSelf);
lifeline.once("close", killSelf);
lifeline.once("error", killSelf);
lifeline.resume();

// Signal the main bootstrap thread only after the lifeline socket is actively monitored.
parentPort?.postMessage("armed");
