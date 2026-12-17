# Kiroshi client

`@wyrd-company/kiroshi-client` is the independent TypeScript client for the Kiroshi service API that the [service contract](../../docs/specifications/service-contract.yml) specifies. Independent programs and the frontend's extension runtime use it to call plugin operations, read and change placement, and receive events from the Kiroshi Controller.

It depends on the published [service contract package](../service-contract/README.md) and nothing else: no module of the stock T3 Code web app, no Node.js module and no other package. It runs wherever `fetch` and `WebSocket` exist: a browser, Desktop's renderer or Node.js.

## Use

```ts
import { createClient, KiroshiError } from "@wyrd-company/kiroshi-client";

const kiroshi = createClient({
  apiUrl: "https://kiroshi.example.internal/api/",
  eventsUrl: "wss://kiroshi.example.internal/events",
  session: () => currentKiroshiSession(),
});

try {
  const { target, result } = await kiroshi.call<{ files: number }>("example.probe/v1/inspect", {
    target: { kind: "thread-server" },
    thread: { environmentId: "env-a", threadId: "thread-1" },
    input: {},
  });
  console.log(`ran on ${target.kind === "agent" ? target.agentId : "the Controller"}: ${result.files} files`);
} catch (error) {
  if (error instanceof KiroshiError && error.code === "unavailable") console.log(`not available: ${error.reason}`);
  else throw error;
}
```

- `call(operation, { target, input, thread?, deadlineMs?, signal?, callId? })` calls an operation by its published name on the target the call names. Aborting `signal` asks the Controller to cancel the call, which then ends with the Controller's answer. A signal already aborted sends nothing and fails at once with `cancelled`. An abort that overtakes the call's submission still stops it, because the Controller keeps the cancel and refuses the call when it arrives.
- `operations()`, `availability()`, `assignment()`, `policies()`, `agents()`, `sessions()` and `jobRecords(instanceId)` read the caller's own part, as the [specification](../../docs/specifications/service-contract.yml) gives it for a service owner, a user and a thread session.
- `markSessionRevoked({ environmentId, sessionId })` records that the server's owner revoked an ended pairing's stock session, or found it gone.
- `change(request)` makes a service owner's change. A change that places a backend answers `confirmation_required` with what it exposes; send it again with `confirm` set to that list.
- `subscribe({ topic, … }, { event, ended })` receives events over one WebSocket. Each subscription's events arrive in sequence, and it ends with the Controller's error, a detected gap, an unsubscribe or a closed connection.
- Every answer and event is checked against the published schema of the version the client declared before it is returned or read. One that does not match, such as one with a member that version does not define, fails with `invalid_reply`; such an event message ends the event connection and its subscriptions.
- Every failed request throws a `KiroshiError` carrying the contract's error: its `code`, `reason` and the HTTP `status`, which is 0 for a call the client refused to send.

## Checks

The package installs on its own with its own lockfile and `pnpm-workspace.yaml`, after the contract package it links to:

```sh
pnpm --dir ../service-contract install --frozen-lockfile
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` type-checks the package and runs its tests. [`test/client.test.ts`](test/client.test.ts) runs the client over real HTTP and WebSocket connections against [a fake Controller](test/support/fake-controller.ts) that decides every request with the contract's reference rules over the conformance fixtures' synthetic world, and validates every value either side sends against the published schemas. [`test/boundary.test.ts`](test/boundary.test.ts) checks that the contract is the only dependency, that `src/` imports only its own modules and the contract's entry, compiles with no ambient types and resolves nothing but its own and the contract's sources, that the contract's unexported paths cannot be reached, and that no stock web app module is named.
