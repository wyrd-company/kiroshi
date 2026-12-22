// Shared helpers for Slice 3 integration tests (dispatcher, policy bindings, multi-Agent
// routing, combined mode, and Controller policy web UI).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { API_VERSION, API_VERSION_HEADER } from "@wyrd-company/kiroshi-service-contract";

import { resolveAgentConfiguration } from "../../src/agent/config.mjs";
import { startAgent } from "../../src/agent/runtime.mjs";
import { resolveConfiguration, startService } from "../../src/main.mjs";
import { makeBuild } from "./builds.mjs";
import { APP, freePort } from "./extensions.mjs";
import { startProvider } from "./oidc-provider.mjs";

export const CONTRACT_HEADERS = { [API_VERSION_HEADER]: API_VERSION };

export async function startOidcProvider() {
  const provider = await startProvider({ clients: { "kiroshi-personal": { redirectUris: [] } } });
  return {
    ...provider,
    setUser(user) {
      provider.state.user = user;
    },
  };
}

/** Polls `predicate()` until truthy or `timeoutMs` passes. */
export async function waitFor(predicate, { timeoutMs = 6_000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((done) => setTimeout(done, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms.`);
}

/** Starts a Controller service (or combined-mode Controller + local Agent) with full extensions. */
export async function startController({
  scratch,
  provider,
  connector,
  owners = ["owner-1"],
  combinedServer = null,
  combinedEnrollCode = null,
  extraOptions = {},
  agentOptions = {},
  localAgentOptions = {},
  jobOptions = {},
  workerLimits = {},
  connectionExecutor = null,
  clock = Date.now,
  stateDir = null,
  buildDir = null,
  listenPort = null,
}) {
  const port = listenPort ?? (await freePort());
  const state = stateDir ?? join(scratch, `controller-${port}`);
  const build = buildDir ?? makeBuild(join(scratch, `build-${port}`), `build-${port}`);
  const origin = `http://127.0.0.1:${port}`;
  provider.clients?.["kiroshi-personal"]?.redirectUris?.push(`${origin}/oauth/callback`);
  const rawOpts = {
    state,
    build,
    origin,
    listen: `127.0.0.1:${port}`,
    "oidc-issuer": provider.issuer,
    "oidc-client-id": "kiroshi-personal",
    owners: JSON.stringify(owners),
    ...(combinedServer ? { "agent-server": combinedServer } : {}),
    ...extraOptions,
  };
  const events = [];
  const running = await startService(
    resolveConfiguration(rawOpts, combinedEnrollCode ? { KIROSHI_AGENT_ENROLL_CODE_VALUE: combinedEnrollCode } : {}),
    {
    connector,
    agentOptions: { heartbeatMs: 5_000, recordTranscripts: true, ...agentOptions },
    localAgentOptions: { heartbeatMs: 5_000, probeMs: 1_500, retryBaseMs: 50, retryMaxMs: 250, recordTranscripts: true, ...localAgentOptions },
    jobOptions,
    workerLimits,
    connectionExecutor,
    clock,
    log: (event, fields) => events.push({ event, ...fields }),
  });

  const api = (path, { method = "GET", body, session, originHeader = APP, headers = {} } = {}) =>
    fetch(new URL(`/api/${path}`, origin), {
      method,
      headers: {
        ...(originHeader ? { Origin: originHeader } : {}),
        ...(session ? { Authorization: `Bearer ${session}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (response) => ({
      status: response.status,
      headers: response.headers,
      body: await response.json().catch(() => null),
    }));

  const v1 = (path, opts = {}) =>
    api(`v1/${path}`, { ...opts, headers: { ...CONTRACT_HEADERS, ...(opts.headers ?? {}) } });

  return { ...running, state, port, origin, events, api, v1 };
}

/** Creates an enrollment code, starts a standalone Agent, approves it, and waits until reconciled. */
export async function enrollAndApproveAgent({
  scratch,
  controller,
  ownerSession,
  serverUrl,
  connector,
  name,
  agentStateDir,
  agentRuntimeOptions = {},
}) {
  const codeRes = await controller.api("agents/enrollment-codes", {
    method: "POST",
    session: ownerSession,
    body: { name },
  });
  if (codeRes.status !== 201) {
    throw new Error(`Failed to create enrollment code: ${JSON.stringify(codeRes.body)}`);
  }
  const stateDir = agentStateDir ?? join(scratch, `agent-${name}-${Math.random().toString(36).slice(2, 8)}`);
  const config = resolveAgentConfiguration(
    {
      state: stateDir,
      "agent-controller": controller.origin,
      "agent-server": serverUrl,
    },
    { KIROSHI_AGENT_ENROLL_CODE_VALUE: codeRes.body.code },
  );
  const agent = await startAgent(config, {
    connector,
    heartbeatMs: 5_000,
    probeMs: 1_500,
    backoffBaseMs: 50,
    backoffMaxMs: 250,
    retryBaseMs: 50,
    retryMaxMs: 250,
    recordTranscripts: true,
    ...agentRuntimeOptions,
  });
  const agentId = agent.enrollment().agentId;
  const approveRes = await applyOwnerChange(controller, ownerSession, { kind: "agent.approve", agentId });
  if (approveRes.status !== 200) {
    throw new Error(`Failed to approve agent ${agentId}: ${JSON.stringify(approveRes.body)}`);
  }
  await waitFor(() => agent.status().reconciled, { label: `agent ${agentId} reconciled` });
  return { agent, agentId, stateDir, config };
}

/** Applies an owner change, automatically sending the returned exposure confirmation when required. */
export async function applyOwnerChange(controller, ownerSession, change, { autoConfirm = true } = {}) {
  const first = await controller.v1("changes", {
    method: "POST",
    session: ownerSession,
    body: { change },
  });
  if (!autoConfirm || first.status !== 200 || first.body?.outcome !== "confirmation_required") {
    return first;
  }
  return controller.v1("changes", {
    method: "POST",
    session: ownerSession,
    body: { change, confirm: first.body.exposure },
  });
}

/** Stages, trusts, and pins a local plugin package directory on the Controller. */
export async function installLocalPlugin(controller, ownerSession, packageDir, { confirmRuntimeChange = false } = {}) {
  const staged = await controller.api("plugins/stage", {
    method: "POST",
    session: ownerSession,
    body: { kind: "local", directory: packageDir },
  });
  if (staged.status !== 201) {
    throw new Error(`Failed to stage plugin at ${packageDir}: ${JSON.stringify(staged.body)}`);
  }
  const trusted = await controller.api("plugins/trust", {
    method: "POST",
    session: ownerSession,
    body: { stagedId: staged.body.stagedId, confirmRuntimeChange },
  });
  if (trusted.status !== 201) {
    throw new Error(`Failed to trust plugin at ${packageDir}: ${JSON.stringify(trusted.body)}`);
  }
  return { staged: staged.body, trusted: trusted.body };
}

/** Writes a synthetic plugin package (JS or Wasm) into `dir` and returns `dir`. */
export function writePluginPackage(dir, pkgJson, files) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkgJson, null, 2)}\n`);
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

/** Publishes a team base revision enabling the given plugin IDs for all users. */
export async function enablePluginsInBase(controller, ownerSession, pluginIds) {
  const cfg = await controller.api("configuration", { session: ownerSession });
  const latestRev = cfg.body.base.latest.revision;
  const plugins = {};
  for (const id of pluginIds) {
    plugins[id] = { enabled: true, settings: {} };
  }
  const pub = await controller.api("configuration/base", {
    method: "POST",
    session: ownerSession,
    body: {
      expectedRevision: latestRev,
      summary: `Enable ${pluginIds.join(", ")}`,
      layer: { id: "base", name: "Team Base", plugins },
    },
  });
  if (pub.status !== 201) {
    throw new Error(`Failed to publish base config: ${JSON.stringify(pub.body)}`);
  }
  return pub.body;
}

/** Enables/disables specific plugins for one user immediately via personal configuration layers. */
export async function setPersonalPluginEnabled(controller, userSession, map) {
  const cfg = await controller.api("configuration", { session: userSession });
  const personalRev = cfg.body.personal.revision;
  const plugins = {};
  for (const [id, enabled] of Object.entries(map)) {
    plugins[id] = { enabled, settings: {} };
  }
  const res = await controller.api("configuration/personal", {
    method: "PUT",
    session: userSession,
    body: {
      expectedRevision: personalRev,
      layers: [{ id: "personal-enable", name: "Personal Enablement", plugins }],
    },
  });
  if (res.status !== 200) {
    throw new Error(`Failed to update personal config: ${JSON.stringify(res.body)}`);
  }
  return res.body;
}
