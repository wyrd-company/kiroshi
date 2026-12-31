import { acceptsVersion } from "@wyrd-company/kiroshi-service-contract";

// Stay inside the window's ten-second deadline, including when a setup module hangs on import.
export const SETUP_MS = 5_000;
export const supportsSetup = (backend) => backend?.runtime === "javascript" && acceptsVersion(backend.backendContract, "1.6");

// Runs the operation that a plugin's manifest names as its `check`, which says what is left to do on this
// host. The Controller and every Agent run it here, so that it can do the same everywhere: it gets `{}` and
// its target, no user and no thread, and every host operation it asks for is refused.

/** How long a check may take. */
export const CHECK_MS = 10_000;
/** Who all checks are for: they share the places of one user, apart from those of the calls. */
const CHECKS = "__check__";

/**
 * Answers what the operation returned, or the error it ended with. `backend` is where the plugin's code is,
 * with its manifest. Nothing cancels a check, so its time is counted here and not from the Controller's
 * clock, which another host may not share.
 */
export async function runCheck(workerHost, { invocationId, pluginId, backend: { runtime, packageDir, modulePath, manifest }, target, signal }) {
  const { operations, check } = manifest.backend;
  const answer = await workerHost.invoke({
    invocationId,
    userId: CHECKS,
    pluginId,
    runtime,
    packageDir,
    modulePath,
    operation: operations.find(({ name }) => name === check),
    input: {},
    targetResolved: target,
    deadlineAt: Date.now() + CHECK_MS,
    signal,
    isCheck: true,
    hostOperation: async ({ operation }) => ({ error: { code: "denied", reason: "grant_missing", message: `A check can use no host operation, and asked for \`${operation}\`.` } }),
  });
  return answer.outcome === "result" ? { result: answer.result.result } : { error: answer.error };
}
