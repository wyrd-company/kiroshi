// The derived DesktopWebLinkCoordinator with Kiroshi's own runtime behind it. It runs with upstream's
// browser suite, which mounts the stock coordinator the same way.
import { expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";

const confirm = vi.hoisted(() => vi.fn(async (_message: string) => false));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => vi.fn()) as never,
  useRouter: (() => ({ navigate: vi.fn(), subscribe: () => () => undefined, state: { matches: [{ params: {} }] } })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => "local" as never,
  usePrimaryEnvironment: (() => ({ environmentId: "local", connection: { phase: "connected" }, serverConfig: {} })) as never,
}));
vi.mock(import("../../confirmDialog"), async (original) => ({ ...(await original()), requestConfirmDialog: confirm }));

import { DesktopWebLinkCoordinator } from "../../components/desktop/DesktopWebLinkCoordinator";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { getKiroshiActivation, kiroshiMemoryKey } from "./activation.ts";

const CONTROLLER = "http://127.0.0.1:3780";
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const signInLink = (attempt: string) => `t3code://pair?pairingUrl=kiroshi-signin:${attempt}.${attempt}-value`;

it("takes the next link while the answer to a cancelled sign-in is still on its way", async () => {
  let answerFirst: (response: Response) => void = () => {};
  const first = new Promise<Response>((resolve) => (answerFirst = resolve));
  let started = 0;
  const presented: string[] = [];
  const deliver: ((url: string) => void)[] = [];
  await using stack = new AsyncDisposableStack();
  stack.use(
    stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/kiroshi-config.json"))
        return json({ kind: "kiroshi-service-configuration", version: 1, signInRequired: true, origin: CONTROLLER, apiUrl: `${CONTROLLER}/api/`, eventsUrl: "ws://127.0.0.1:3780/ws" });
      if (url.endsWith("/auth/sign-in")) return json({ attemptId: `attempt-${(started += 1)}`, authorizationUrl: "https://id.example.com/", secret: "the-secret" });
      if (!String(init?.body).includes("returnValue")) return json({ status: "pending" });
      presented.push(url.split("/").at(-1)!);
      return url.endsWith("attempt-1") ? first : json({ status: "signed_in", session: "a-session", user: { userId: "ben", name: "Ben Ortiz", email: "ben@example.com", owner: false } });
    }),
  );
  stack.use(
    stubGlobal("desktopBridge", {
      getClientSettings: async () => null,
      getLocalEnvironmentEnabled: () => true,
      openExternal: async () => true,
      webLinks: { onOpen: (listener: (url: string) => void) => (deliver.push(listener), () => undefined), setReady: async () => undefined },
    }),
  );
  const activation = getKiroshiActivation();
  stack.defer(() => (activation.close(), localStorage.clear()));
  localStorage.setItem(kiroshiMemoryKey(CONTROLLER), JSON.stringify({ account: "ana" }));
  await activation.start();
  stack.use(
    await render(
      <AppAtomRegistryProvider>
        <DesktopWebLinkCoordinator />
      </AppAtomRegistryProvider>,
    ),
  );
  const open = (url: string) => act(async () => deliver.at(-1)!(url));

  await activation.beginSignIn();
  await open(signInLink("attempt-1"));
  await vi.waitFor(() => expect(presented).toEqual(["attempt-1"]));
  activation.cancelSignIn();

  await activation.beginSignIn();
  await open(signInLink("attempt-2"));
  await vi.waitFor(() => expect(activation.getState().accountToConfirm?.name).toBe("Ben Ortiz"));
  // A stock link is not held up either, and still reaches the stock pairing code.
  await open(`t3code://pair?pairingUrl=${encodeURIComponent("https://server.example.com/pair#token=ABC123")}`);
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("https://server.example.com")));

  await act(async () => answerFirst(json({ status: "signed_in", session: "too-late", user: { userId: "ana", name: "Ana Lee", email: null, owner: false } })));
  expect(activation.getState().accountToConfirm?.name).toBe("Ben Ortiz");
  expect(presented).toEqual(["attempt-1", "attempt-2"]);
});
