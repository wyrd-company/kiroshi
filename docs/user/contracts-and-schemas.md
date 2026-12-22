---
title: Contracts and JSON Schemas
product: kiroshi
order: 10
---

# Contracts and JSON Schemas

Kiroshi publishes machine-readable JSON Schemas for its public extension points, plugin package manifests, layered configuration documents, HTTP/WebSocket service API, and Controller-to-Agent protocol. Every schema is synchronized directly from Kiroshi's contract definitions and checked on every commit.

## Published JSON Schemas

| Contract | Schema file | Covers |
| --- | --- | --- |
| Frontend extensions | [frontend-extensions.schema.v1.json](schemas/frontend-extensions.schema.v1.json) | Frontend plugin declarations, the five Desktop UI extension points, lifecycle payloads, and thread field values |
| Layered configuration | [layered-configuration.schema.v1.json](schemas/layered-configuration.schema.v1.json) | Team base layers, personal layers, plugin enablement entries, effective configuration provenance, and conflict diagnostics |
| Plugin packages | [plugin-packages.schema.v1.json](schemas/plugin-packages.schema.v1.json) | `package.json` `kiroshi` manifests, backend runtime declarations, operation schemas, MCP tool metadata, and background job definitions |
| Service HTTP & WebSocket API | [service-contract.api.schema.v1.json](schemas/service-contract.api.schema.v1.json) | Versioned `v1/` API requests and responses (`Kiroshi-Api-Version: 1.0`), `CallResult`, `ApiError`, `/ws` events, sessions, policies, assignments, and job records |
| Controller-to-Agent protocol | [service-contract.agent.schema.v1.json](schemas/service-contract.agent.schema.v1.json) | `/ws/agent` enrollment, reconciliation, package transfer (`package_request` / `package_chunk`), invocation dispatch, deletion acknowledgements, and worker journal reports |

## API versioning and authentication headers

- Every `/api/v1/*` HTTP route requires `Kiroshi-Api-Version: 1.0` and `Authorization: Bearer <token>`.
- Requests must match the Controller's configured `--origin` host and send either no `Origin` header, `t3code://app`, or the Controller's own origin. Kiroshi never sets cookies or wildcard CORS headers.
- The event WebSocket at `/ws` expects an initial contract `hello` message carrying the bearer session token before subscribing to `thread` or `availability` streams.

## Core API route summary

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /healthz` | Public | Service status, signing fingerprint, active build, and known-good build |
| `GET /kiroshi-config.json` | Signed frontend | Credential-free `origin`, `apiUrl`, and `eventsUrl` for the Desktop window |
| `POST /api/auth/sign-in` | Public | Start a PKCE browser sign-in attempt with confirmation code |
| `GET /api/auth/session` | User session | Current signed-in user identity and expiry |
| `GET /api/pairings`, `POST /api/pairings` | User session | List or create T3 Code server pairings |
| `GET /api/configuration`, `POST /api/configuration/base`, `PUT /api/configuration/personal` | User / Owner | Read effective configuration and provenance; publish base or personal layers |
| `POST /api/v1/calls` | Session + `1.0` | Invoke an authorized plugin operation |
| `GET /api/v1/operations`, `GET /api/v1/availability`, `GET /api/v1/assignment` | Session + `1.0` | Discover usable operations, target availability, and effective assignments |
| `GET /api/v1/agents`, `POST /api/v1/changes` | Session / Owner + `1.0` | Inspect Agents and apply owner changes (`agent.approve`, `agent.revoke`, `agent.tags`, `reach.confirm`, policy bindings) |
| `GET /api/v1/sessions`, `POST /api/v1/sessions/mark-revoked` | Session + `1.0` | Track ended T3 Code server pairings and mark revoked stock sessions |
| `GET /api/v1/jobs/<instanceId>/records` | Session + `1.0` | Inspect durable background job occurrence history |
| `POST /mcp` | User or thread session | Streamable HTTP MCP JSON-RPC 2.0 endpoint (`tools/list`, `tools/call`) |
