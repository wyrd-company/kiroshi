// A small team's projects and threads, and the fake connection that serves them, for the browser tests of
// this folder. The upstream fake server keeps every thread in one project and at rest, so each thread gets
// its project and state here. A test mocks the app's connection with `teamDriver`, so nothing in this file
// can import the app.
import { ORCHESTRATION_V2_WS_METHODS, type OrchestrationV2ShellStreamItem } from "@t3tools/contracts/orchestrationV2";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { fakeDriver, PROJECT_ID, type FakeDriver } from "../../../test/fakeEnvironment";
import { createExample } from "./example.fixture.ts";

type Shell = Extract<OrchestrationV2ShellStreamItem, { readonly kind: "snapshot" }>["snapshot"]["threads"][number];

export interface TeamThread {
  readonly id: string;
  readonly title: string;
  readonly project: string;
  readonly shell?: Partial<Shell>;
}

const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
const WORKING = { status: "running" } as Partial<Shell>;
const SETTLED = { settledOverride: "settled", settledAt: AT } as Partial<Shell>;

export const TEAM: readonly TeamThread[] = [
  { id: "shipping", title: "Shipping step before payment", project: "storefront" },
  { id: "address", title: "Address form validation", project: "storefront" },
  { id: "dates", title: "Update the date library", project: "upkeep" },
  { id: "invoice", title: "Invoice PDF export", project: "billing" },
  { id: "refunds", title: "Tax rounding on refunds", project: "billing", shell: WORKING },
  { id: "guide", title: "Getting started, rewritten", project: "docs", shell: WORKING },
  { id: "coupons", title: "Coupon codes at checkout", project: "storefront", shell: SETTLED },
  { id: "ledger", title: "Ledger export for March", project: "billing", shell: SETTLED },
];

export const RELEASES = [
  { value: "spring", label: "Spring" },
  { value: "invoices", label: "Invoices" },
  { value: "none", label: "Unplanned" },
] as const;

export const teamExample = () =>
  createExample({
    releases: RELEASES,
    release: { shipping: "spring", address: "spring", coupons: "spring", invoice: "invoices", refunds: "invoices", ledger: "invoices", dates: "none", guide: "none" },
    work: { shipping: "feature", address: "fix", coupons: "feature", invoice: "feature", refunds: "fix", ledger: "upkeep", dates: "upkeep", guide: "upkeep" },
  });

type Capabilities = Partial<ServerConfig["environment"]["capabilities"]>;
let shells: ReadonlyMap<string, TeamThread> = new Map();
let capabilities: Capabilities = {};
/** What a thread is by the time the T3 Code server sends it, as when someone else has used it. */
export const laterThreads = new Map<string, Partial<Shell>>();

/** Sets the threads that the connection serves, and what the T3 Code server can do beside the usual. */
export function serveTeam(threads: readonly TeamThread[], more: Capabilities = {}): void {
  shells = new Map(threads.map((thread) => [thread.id, thread]));
  capabilities = more;
  laterThreads.clear();
}

const capable = <Config extends Pick<ServerConfig, "environment">>(config: Config): Config => ({ ...config, environment: { ...config.environment, capabilities: { ...config.environment.capabilities, ...capabilities } } });

const placed = (thread: Shell): Shell => {
  const team = shells.get(thread.id);
  if (team === undefined) return thread;
  // The last ones first, a few minutes apart, so that the list keeps the order above.
  const at = DateTime.makeUnsafe(Date.now() - (2 + 7 * [...shells.keys()].indexOf(thread.id)) * 60_000);
  return { ...thread, createdAt: at, updatedAt: at, latestUserMessageAt: at, projectId: projectId(team.project), ...team.shell };
};

const named = <Project extends { readonly id: string; readonly title: string }>(project: Project): Project => (project.id === PROJECT_ID ? { ...project, title: "storefront" } : project);

/** The upstream fake connection, with each thread in its project and its state. */
export const teamDriver: FakeDriver = {
  ...fakeDriver,
  connect: (entry) =>
    fakeDriver.connect(entry).pipe(
      Effect.map((lease) => ({
        ...lease,
        session: {
          ...lease.session,
          initialConfig: lease.session.initialConfig.pipe(Effect.map(capable)),
          subscribeServerConfig: () => lease.session.subscribeServerConfig().pipe(Stream.map((event) => ("config" in event ? { ...event, config: capable(event.config) } : event) as typeof event)),
          client: new Proxy(lease.session.client, {
            get: (client, method) => {
              const call = Reflect.get(client, method) as (input: unknown) => Stream.Stream<OrchestrationV2ShellStreamItem>;
              if (method !== ORCHESTRATION_V2_WS_METHODS.subscribeShell) return call;
              return (input: unknown) =>
                call(input).pipe(
                  Stream.map((item) => (item.kind === "thread.updated" ? { ...item, thread: { ...item.thread, ...laterThreads.get(item.thread.id) } } : item.kind === "snapshot" ? { ...item, snapshot: { ...item.snapshot, projects: item.snapshot.projects.map(named), threads: item.snapshot.threads.map(placed) } } : item)),
                );
            },
          }),
        },
      })),
    ),
};

export const projectId = (title: string) => (title === "storefront" ? PROJECT_ID : ProjectId.make(`project-${title}`));
