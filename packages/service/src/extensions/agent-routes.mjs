// Modular HTTP route definitions for Kiroshi Agents: contract endpoints `GET v1/agents` and
// `POST v1/changes`, plus owner-only enrollment code creation and Agent display-name updates.
// Imported by `api.mjs` to keep shared routing files minimal.
import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

export function createAgentRoutes({ agents, authenticate, contractCaller, readJson, malformed }) {
  if (!agents) return [];
  return [
    [
      "POST",
      /^agents\/enrollment-codes$/u,
      async (request) => {
        const { user } = authenticate(request);
        const body = (await readJson(request)) ?? {};
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw malformed("Send a JSON object, optionally with ttlSeconds or name.");
        }
        return [201, agents.createEnrollmentCode(user, body)];
      },
    ],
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
      /^v1\/agents$/u,
      (request) => {
        const verified = contractCaller(request);
        return [200, agents.listForUser(verified.user, verified.kind ?? "user")];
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
        return [200, await agents.applyOwnerChange(verified.user, body, verified.kind ?? "user")];
      },
    ],
  ];
}
