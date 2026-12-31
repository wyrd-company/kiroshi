// The part that connects this window's servers, with Kiroshi's own runtime behind it, a made-up Controller and
// T3 Code's command for pairing links played by the test. It runs with upstream's browser suite.
import { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentConnectHttp";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";

const t3 = vi.hoisted(() => ({ asked: [] as unknown[], answer: (): unknown => undefined }));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIdentities: (() => IDENTITIES) as never,
  useConnectedEnvironmentIds: (() => CONNECTED) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({ ...(await original()), readPreparedConnection: (() => ({ httpBaseUrl: "http://127.0.0.1:3773/" })) as never }));
vi.mock(import("../../state/auth"), () => ({
  authEnvironment: { createPairingCredential: { label: "create-pairing-credential", run: (_registry: unknown, value: unknown) => (t3.asked.push(value), t3.answer()) } } as never,
}));

import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { getKiroshiActivation, kiroshiMemoryKey } from "./activation.ts";
import { KiroshiServers } from "./servers.tsx";

const IDENTITIES = [{ environmentId: "env-studio", label: "studio" }, { environmentId: "env-lab", label: "lab" }];
const CONNECTED = ["env-studio"];
const CONTROLLER = "http://127.0.0.1:3780";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

it("asks T3 Code for a link that allows only what Kiroshi does there, and says when the person may not make one", async () => {
  const user = { userId: "ben", name: "Ben Ortiz", email: "ben@example.com", owner: false };
  const requests: string[] = [];
  let paired = false;
  await using stack = new AsyncDisposableStack();
  stack.use(stubGlobal("WebSocket", class extends EventTarget { send() {} close() {} } as never));
  stack.use(
    stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      const { pathname, search } = new URL(String(input), CONTROLLER);
      requests.push(`${init?.method ?? "GET"} ${pathname}${search} ${String(init?.body ?? "")}`.trim());
      if (pathname === "/kiroshi-config.json") return json({ kind: "kiroshi-service-configuration", version: 1, signInRequired: true, origin: CONTROLLER, apiUrl: `${CONTROLLER}/api/`, eventsUrl: "ws://127.0.0.1:3780/ws" });
      if (pathname === "/api/auth/session") return json({ user });
      if (pathname === "/api/pairings") return (paired = true), json({}, 201);
      return json({ revision: 1, user, plugins: [], suspended: [], waitingServers: paired ? [] : [{ environmentId: "env-studio", plugins: ["host-monitor"] }] });
    }),
  );
  localStorage.setItem(kiroshiMemoryKey(CONTROLLER), JSON.stringify({ session: "a-session" }));
  const activation = getKiroshiActivation();
  stack.defer(() => (activation.close(), localStorage.clear()));

  t3.answer = () => Effect.fail(new EnvironmentScopeRequiredError({ code: "insufficient_scope", requiredScope: "access:write", traceId: "trace" }));
  await activation.start();
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <KiroshiServers />
      </AppAtomRegistryProvider>,
    ),
  );
  await vi.waitFor(() => expect(activation.getState().serverConnections).toEqual([{ environmentId: "env-studio", label: "studio", plugins: ["host-monitor"], state: "no_access" }]));
  expect(requests).toContain('POST /api/frontend/activation {"servers":["env-studio","env-lab"]}');
  expect(requests.filter((request) => request.startsWith("POST /api/pairings"))).toEqual([]);

  t3.answer = () => Effect.succeed({ id: "link", credential: "ABC123" });
  await activation.signOut();
  await activation.setSession("another-session");
  await vi.waitFor(() => expect(paired).toBe(true));
  expect(t3.asked.at(-1)).toEqual({ environmentId: "env-studio", input: { label: "Kiroshi (Ben Ortiz)", scopes: ["orchestration:read", "orchestration:operate"] } });
  expect(requests.filter((request) => request.includes("ABC123"))).toEqual([`POST /api/pairings ${JSON.stringify({ environmentId: "env-studio", link: "http://127.0.0.1:3773/pair#token=ABC123" })}`]);
  await vi.waitFor(() => expect(activation.getState().serverConnections).toEqual([]));
});
