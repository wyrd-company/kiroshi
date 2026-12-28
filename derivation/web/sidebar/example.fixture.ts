// The example plugin for the sidebar: a page that opens from the icon row, and two fields in the
// filter menu. The browser tests run it, and `derivation/fixtures/sidebar.ts` puts it in a fixture build.
import type { FieldChoice, FieldEntry, FieldSink, FrontendPluginDefinition, ThreadRef } from "../frontend-extensions/index.ts";

const icon = (paths: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
const ROCKET = icon('<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>');
const WRENCH = icon('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>');

type FieldId = "release" | "work";

export interface Example {
  readonly definition: FrontendPluginDefinition;
  /** Replaces the releases, as a plugin does when they change while the window is open. */
  setReleases(choices: readonly FieldChoice[]): void;
  /** Gives a thread a value, or none. */
  assign(field: FieldId, threadId: string, value: string | null): void;
  fail(field: FieldId, message: string): void;
  /** The threads a field was last asked about. */
  threads(field: FieldId): readonly ThreadRef[];
}

export function createExample({ releases, release, work }: {
  readonly releases: readonly FieldChoice[];
  readonly release: Readonly<Record<string, string>>;
  readonly work: Readonly<Record<string, string>>;
}): Example {
  let choices = releases;
  const values: Record<FieldId, Map<string, string | null>> = { release: new Map(Object.entries(release)), work: new Map(Object.entries(work)) };
  const running = new Map<FieldId, { readonly sink: FieldSink; threads: readonly ThreadRef[] }>();
  const publish = (field: FieldId) => {
    const run = running.get(field);
    run?.sink.set(run.threads.map((thread): FieldEntry => ({ thread, value: values[field].get(thread.threadId) ?? null })));
  };
  const observe = (field: FieldId) => ({ threads, sink }: { readonly threads: readonly ThreadRef[]; readonly sink: FieldSink }) => {
    const run = { sink, threads };
    running.set(field, run);
    if (field === "release") sink.setChoices?.(choices);
    publish(field);
    return {
      update(next: readonly ThreadRef[]) {
        run.threads = next;
        publish(field);
      },
      dispose() {
        if (running.get(field) === run) running.delete(field);
      },
    };
  };
  return {
    definition: {
      pluginId: "example.releases",
      contractVersion: "1.3",
      contributions: [
        {
          point: "sidebar-page",
          id: "plan",
          title: "Releases",
          icon: ROCKET,
          mount({ element }) {
            const document = element.ownerDocument;
            const list = document.createElement("ul");
            for (const { value, label } of choices) {
              const item = document.createElement("li");
              const count = [...values.release.values()].filter((assigned) => assigned === value).length;
              item.textContent = `${label}: ${count} ${count === 1 ? "thread" : "threads"}`;
              list.append(item);
            }
            element.append(list);
          },
        },
        {
          point: "thread-field",
          id: "release",
          title: "Release",
          icon: ROCKET,
          singular: "release",
          plural: "releases",
          valueType: "choice",
          choices: [{ value: "none", label: "Unplanned" }],
          capabilities: ["display", "group", "filter"],
          observe: observe("release"),
        },
        {
          point: "thread-field",
          id: "work",
          title: "Type of work",
          order: 1,
          icon: WRENCH,
          singular: "type of work",
          plural: "types of work",
          valueType: "choice",
          choices: [{ value: "feature", label: "Feature" }, { value: "fix", label: "Fix" }, { value: "upkeep", label: "Upkeep" }],
          capabilities: ["group", "filter"],
          observe: observe("work"),
        },
      ],
    },
    setReleases(next) {
      choices = next;
      running.get("release")?.sink.setChoices?.(next);
      publish("release");
    },
    assign(field, threadId, value) {
      values[field].set(threadId, value);
      publish(field);
    },
    fail(field, message) {
      running.get(field)?.sink.fail(message);
    },
    threads: (field) => running.get(field)?.threads ?? [],
  };
}
