// Modular HTTP route definitions for Kiroshi Agents: contract endpoints `GET v1/agents` and
// `POST v1/changes`, plus owner-only Agent display-name updates.
// Imported by `api.mjs` to keep shared routing files minimal.
import { API_VERSION, API_VERSION_HEADER, isApiValue } from "@wyrd-company/kiroshi-service-contract";

export function createAgentRoutes({ agents, authenticate, contractCaller, readJson, malformed }) {
  if (!agents) return [];
  /** The caller and body of a request about updating servers. Who asks is checked again once the body arrived, so an owner whose session ended meanwhile updates nothing. */
  const readUpdate = async (request) => {
    contractCaller(request, "1.7");
    const body = await readJson(request);
    return { user: contractCaller(request, "1.7").user, body };
  };
  const updateRoute = async (request, agentId) => {
    const { user, body } = await readUpdate(request);
    if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).length > 0) throw malformed("Send {}.");
    return [200, agents.updateServers(user, agentId)];
  };
  return [
    [
      "PATCH",
      /^agents\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/u,
      async (request, [agentId]) => {
        const { user } = authenticate(request);
        const body = await readJson(request);
        if (typeof body !== "object" || body === null || typeof body.name !== "string") {
          throw malformed("Send { name }.");
        }
        return [200, agents.renameAgent(user, agentId, body.name)];
      },
    ],
    [
      "GET",
      /^controller\/agent-approval\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/u,
      (request, [agentId]) => {
        const { user } = authenticate(request);
        return [200, agents.reviewApproval(user, agentId)];
      },
    ],
    [
      "POST",
      /^controller\/agent-approval\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/u,
      async (request, [agentId]) => {
        const body = await readJson(request);
        const { user } = authenticate(request);
        const change = { kind: "agent.approve", agentId };
        const approval = { change, confirm: body?.exposure };
        if (!Number.isSafeInteger(body?.revision) || !Array.isArray(body.exposure) || !isApiValue("ChangeRequest", approval)) {
          throw malformed("Send the revision and exposure from the approval review.");
        }
        return [200, await agents.applyOwnerChange(user, approval, "user", API_VERSION, body.revision)];
      },
    ],
    [
      "GET",
      /^controller\/rejected$/u,
      (request) => [200, { requests: agents.rejectedRequests(authenticate(request).user) }],
    ],
    [
      "POST",
      /^controller\/rejected\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/u,
      (request, [agentId]) => {
        agents.allowRequest(authenticate(request).user, agentId);
        return [200, { waiting: true }];
      },
    ],
    [
      "POST",
      /^controller\/remove-server\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/u,
      async (request, [agentId]) => {
        const { revision } = await readJson(request) ?? {};
        const { user } = authenticate(request);
        if (!Number.isSafeInteger(revision)) throw malformed("Review the server first.");
        return [200, await agents.applyOwnerChange(user, { change: { kind: "agent.revoke", agentId } }, "user", API_VERSION, revision)];
      },
    ],
    [
      "POST",
      /^controller\/update-servers$/u,
      (request) => updateRoute(request),
    ],
    [
      "POST",
      /^controller\/agents\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\/update$/u,
      (request, [agentId]) => updateRoute(request, agentId),
    ],
    [
      "POST",
      /^controller\/update-servers\/cancel$/u,
      async (request) => {
        const { user, body } = await readUpdate(request);
        if (!isApiValue("ServerRolloutCancel", body)) throw malformed("Send a ServerRolloutCancel: { force? }.");
        return [200, agents.cancelServerUpdates(user, body)];
      },
    ],
    [
      "GET",
      /^v1\/agents$/u,
      (request) => {
        const verified = contractCaller(request);
        return [200, agents.listForUser(verified.user, verified.kind ?? "user", request.headers[API_VERSION_HEADER.toLowerCase()])];
      },
    ],
    [
      "POST",
      /^v1\/changes$/u,
      async (request) => {
        const verified = contractCaller(request);
        const body = await readJson(request);
        if (!isApiValue("ChangeRequest", body)) {
          throw malformed("Send a valid ChangeRequest: { change, confirm? }.");
        }
        return [200, await agents.applyOwnerChange(verified.user, body, verified.kind ?? "user", request.headers[API_VERSION_HEADER.toLowerCase()])];
      },
    ],
  ];
}
