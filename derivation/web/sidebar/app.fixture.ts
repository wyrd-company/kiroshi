// Opens the whole app with a small team's threads in its sidebar, for the browser tests of this folder.
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import * as primaryAuth from "../../environments/primary/auth";
import { ENVIRONMENT_ID, installFakeEnvironment, threadWithHistory, type FakeThread } from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";
import { startMainAppLocationTracking } from "../../components/sidebar/mainAppLocation";
import { useUiStateStore } from "../../uiStateStore";
import { setKiroshiDefinitions } from "../host/registry-store.ts";
import { useFieldView } from "./fields.tsx";
import { projectId, serveTeam, TEAM, type TeamThread } from "./team.fixture.ts";

const fakeThread = ({ id, title }: TeamThread): FakeThread => ({ ...threadWithHistory(id, 1), id: id as ThreadId, title });

/** Opens the app on a thread, with these plugins registered. The caller disposes what it returns. */
export async function openTeamApp({ plugins = [], granted = [], threads = TEAM, histories = {}, at = "shipping", settings = {}, server = {}, capabilities = {}, width = 1200, height = 860 }: {
  readonly plugins?: readonly unknown[];
  /** The access the person has approved for every plugin. */
  readonly granted?: readonly string[];
  readonly threads?: readonly TeamThread[];
  /** What a thread holds instead of one answered question, by its ID. */
  readonly histories?: Readonly<Record<string, Partial<FakeThread>>>;
  /** A thread, or the path of another page. */
  readonly at?: string;
  /** Settings of the T3 Code server. */
  readonly settings?: Record<string, unknown>;
  /** What else the fake T3 Code server does. */
  readonly server?: Omit<NonNullable<Parameters<typeof installFakeEnvironment>[1]>, "settings" | "extraProjects">;
  readonly capabilities?: Parameters<typeof serveTeam>[1];
  readonly width?: number;
  readonly height?: number;
} = {}) {
  await using stack = new AsyncDisposableStack();
  serveTeam(threads, capabilities);
  const projects = [...new Set(threads.map(({ project }) => project))].filter((title) => title !== "storefront");
  stack.use(installFakeEnvironment(threads.map((thread) => ({ ...fakeThread(thread), ...histories[thread.id] })), { ...server, settings, extraProjects: projects.map((title) => ({ id: projectId(title), title })) }));
  stack.use(vi.spyOn(primaryAuth, "resolveInitialServerAuthGateState").mockResolvedValue({ status: "authenticated" }));
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  stack.defer(() => {
    setKiroshiDefinitions([]);
    useFieldView.setState(useFieldView.getInitialState(), true);
  });
  setKiroshiDefinitions(plugins.map((definition, index) => ({ source: `plugin-${index}`, definition, granted })));
  await page.viewport(width, height);
  // The app's entry starts this, which the upstream harness leaves out.
  const track = (router: Parameters<typeof startMainAppLocationTracking>[0]) => stack.defer(startMainAppLocationTracking(router));
  const { router } = stack.use(await openApp(at.startsWith("/") ? at : `/${ENVIRONMENT_ID}/${at}`, track));
  const owned = stack.move();
  return { router, [Symbol.asyncDispose]: () => owned.disposeAsync() };
}
