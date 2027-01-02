// Builds the scope each contribution receives. Every function copies only the members the
// contract names, as strings and booleans, and freezes the result, so stock objects,
// credentials, the desktop bridge and clients never reach a contribution through a scope.
import type {
  CheckedMessage,
  ComposerButtonScope,
  ActiveTarget,
  MessageCheckScope,
  MessageDelivery,
  PageLocation,
  ProjectRef,
  RightPanelTabScope,
  ScopeByPoint,
  SettingSource,
  SettingsSectionScope,
  SettingsSnapshot,
  SettingsTargetStatus,
  SidebarPageScope,
  SidebarWidgetScope,
  ThreadDetailsWidgetScope,
  ThreadRef,
  ThreadScope,
  MessageActionScope,
  ViewPointId,
} from "./contract.ts";
import { T3_CODE_ID_MAX_LENGTH, T3_CODE_ID_PATTERN } from "./schema.generated.ts";
import { setOwn } from "./internal.ts";

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new TypeError(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${what} must be a non-empty string`);
  return value;
}

function t3CodeId(value: unknown, what: string): string {
  const id = text(value, what);
  if ([...id].length > T3_CODE_ID_MAX_LENGTH || !T3_CODE_ID_PATTERN.test(id)) throw new TypeError(`${what} must be a T3 Code ID`);
  return id;
}

function flag(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") throw new TypeError(`${what} must be a boolean`);
  return value;
}

export function createThreadRef(input: unknown): ThreadRef {
  const source = record(input, "thread");
  return Object.freeze({
    environmentId: t3CodeId(source.environmentId, "thread.environmentId"),
    threadId: t3CodeId(source.threadId, "thread.threadId"),
  });
}

export function createProjectRef(input: unknown): ProjectRef {
  const source = record(input, "project");
  return Object.freeze({
    environmentId: t3CodeId(source.environmentId, "project.environmentId"),
    projectId: t3CodeId(source.projectId, "project.projectId"),
  });
}

function optional<T>(value: unknown, create: (input: unknown) => T): T | null {
  return value === null || value === undefined ? null : create(value);
}

/** One key for several IDs. They can hold any character, so nothing put between them would keep two lists apart. */
export function idKey(...ids: readonly string[]): string {
  return JSON.stringify(ids);
}

/** A stable key for a thread. Thread IDs repeat across environments, so the key holds both. */
export function threadKey(thread: ThreadRef): string {
  return idKey(thread.environmentId, thread.threadId);
}

export function sameThread(a: ThreadRef | null, b: ThreadRef | null): boolean {
  if (a === null || b === null) return a === b;
  return a.environmentId === b.environmentId && a.threadId === b.threadId;
}

export function createPageLocation(input: unknown): PageLocation {
  const source = input === undefined ? {} : record(input, "location");
  const path = source.path === undefined ? "" : source.path;
  if (typeof path !== "string") throw new TypeError("location.path must be a string");
  const segments = path.split("/").filter((segment) => segment.length > 0);
  const search: Record<string, string> = {};
  if (source.search !== undefined) {
    const entries = Object.entries(record(source.search, "location.search"));
    for (const [key, value] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (key.length === 0) throw new TypeError("location.search keys must be non-empty");
      if (typeof value !== "string") throw new TypeError(`location.search.${key} must be a string`);
      setOwn(search, key, value);
    }
  }
  return Object.freeze({ path: segments.join("/"), search: Object.freeze(search) });
}

export function createSidebarWidgetScope(input: unknown): SidebarWidgetScope {
  const source = record(input, "scope");
  return Object.freeze({
    activeThread: optional(source.activeThread, createThreadRef),
    activeProject: optional(source.activeProject, createProjectRef),
  });
}

export function createSidebarPageScope(input: unknown): SidebarPageScope {
  const source = record(input, "scope");
  return Object.freeze({ location: createPageLocation(source.location) });
}

function threadScope(source: Record<string, unknown>): ThreadScope {
  return {
    thread: createThreadRef(source.thread),
    project: optional(source.project, createProjectRef),
    isServerThread: flag(source.isServerThread, "scope.isServerThread"),
  };
}

export function createThreadDetailsWidgetScope(input: unknown): ThreadDetailsWidgetScope {
  return Object.freeze(threadScope(record(input, "scope")));
}

export const createComposerButtonScope: (input: unknown) => ComposerButtonScope = createThreadDetailsWidgetScope;

export function createCheckedMessage(input: unknown): CheckedMessage {
  const source = record(input, "message");
  const delivery = text(source.delivery, "message.delivery");
  if (delivery !== "new-turn" && delivery !== "queue" && delivery !== "running-turn") throw new TypeError("message.delivery must be new-turn, queue or running-turn");
  return Object.freeze({
    messageId: t3CodeId(source.messageId, "message.messageId"),
    thread: createThreadRef(source.thread),
    project: createProjectRef(source.project),
    isServerThread: flag(source.isServerThread, "message.isServerThread"),
    providerInstanceId: t3CodeId(source.providerInstanceId, "message.providerInstanceId"),
    model: text(source.model, "message.model"),
    delivery: delivery satisfies MessageDelivery,
  });
}

export function createMessageActionScope(input: unknown): MessageActionScope {
  const source = record(input, "scope");
  const message = record(source.message, "scope.message");
  const { role, text: body } = message;
  if (role !== "user" && role !== "assistant") throw new TypeError("scope.message.role must be user or assistant");
  if (typeof body !== "string") throw new TypeError("scope.message.text must be a string");
  return Object.freeze({
    thread: createThreadRef(source.thread),
    message: Object.freeze({ messageId: t3CodeId(message.messageId, "scope.message.messageId"), role, text: body }),
  });
}

export function createMessageCheckScope(input: unknown): MessageCheckScope {
  const source = record(input, "scope");
  return Object.freeze({
    ...threadScope(source),
    limitReached: flag(source.limitReached, "scope.limitReached"),
    message: optional(source.message, createCheckedMessage),
  });
}

export function createRightPanelTabScope(input: unknown): RightPanelTabScope {
  const source = record(input, "scope");
  return Object.freeze({ ...threadScope(source), visible: flag(source.visible, "scope.visible") });
}

function revision(value: unknown, what: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) throw new TypeError(`${what} must be a revision number`);
  return value as number;
}

/** A frozen copy of a plain JSON value. */
function json(value: unknown, what: string): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
  if (Array.isArray(value)) return Object.freeze(value.map((item, index) => json(item, `${what}[${index}]`)));
  if (typeof value !== "object") throw new TypeError(`${what} must be a JSON value`);
  return jsonRecord(value, what);
}

function mapRecord<Value>(value: unknown, what: string, copy: (item: unknown, what: string) => Value): Readonly<Record<string, Value>> {
  const result: Record<string, Value> = {};
  for (const [key, item] of Object.entries(record(value, what))) setOwn(result, key, copy(item, `${what}.${key}`));
  return Object.freeze(result);
}

const jsonRecord = (value: unknown, what: string): Readonly<Record<string, unknown>> => mapRecord(value, what, json);

function list<Value>(value: unknown, what: string, copy: (item: unknown, what: string) => Value): readonly Value[] {
  if (!Array.isArray(value)) throw new TypeError(`${what} must be an array`);
  return Object.freeze(value.map((item, index) => copy(item, `${what}[${index}]`)));
}

function settingSource(input: unknown, what: string): SettingSource {
  const source = record(input, what);
  if (source.layerKind !== "base" && source.layerKind !== "personal") throw new TypeError(`${what}.layerKind must be base or personal`);
  return Object.freeze({
    layerId: text(source.layerId, `${what}.layerId`),
    layerName: text(source.layerName, `${what}.layerName`),
    layerKind: source.layerKind,
    revision: revision(source.revision, `${what}.revision`),
  });
}

function activeTarget(input: unknown, what: string): ActiveTarget {
  const source = record(input, what);
  if (source.kind === "controller") return Object.freeze({ kind: "controller" });
  if (source.kind !== "agent") throw new TypeError(`${what}.kind must be controller or agent`);
  return Object.freeze({
    kind: "agent",
    agentId: text(source.agentId, `${what}.agentId`),
    environmentId: t3CodeId(source.environmentId, `${what}.environmentId`),
    ...(source.label === undefined ? {} : { label: text(source.label, `${what}.label`) }),
  });
}

function targetStatus(input: unknown, what: string): SettingsTargetStatus {
  const source = record(input, what);
  if (source.status !== "active" && source.status !== "inactive") throw new TypeError(`${what}.status must be active or inactive`);
  return Object.freeze({
    target: activeTarget(source.target, `${what}.target`),
    status: source.status,
    ...(source.reason === undefined ? {} : { reason: text(source.reason, `${what}.reason`) }),
  });
}

export function createSettingsSnapshot(input: unknown, what = "settings"): SettingsSnapshot {
  const settings = record(input, what);
  const provenance = record(settings.provenance, `${what}.provenance`);
  const revisions = record(settings.revisions, `${what}.revisions`);
  return Object.freeze({
    effective: jsonRecord(settings.effective, `${what}.effective`),
    provenance: Object.freeze({
      enabled: optional(provenance.enabled, (value) => settingSource(value, `${what}.provenance.enabled`)),
      settings: mapRecord(provenance.settings, `${what}.provenance.settings`, settingSource),
    }),
    conflicts: list(settings.conflicts, `${what}.conflicts`, jsonRecord),
    revisions: Object.freeze({
      baseRevision: revision(revisions.baseRevision, `${what}.revisions.baseRevision`),
      personalRevision: revision(revisions.personalRevision, `${what}.revisions.personalRevision`),
    }),
  });
}

export function createSettingsSectionScope(input: unknown): SettingsSectionScope {
  const source = record(input, "scope");
  return Object.freeze({
    pluginId: text(source.pluginId, "scope.pluginId"),
    settings: createSettingsSnapshot(source.settings, "scope.settings"),
    targets: list(source.targets, "scope.targets", targetStatus),
  });
}

const builders: { readonly [P in ViewPointId]: (input: unknown) => ScopeByPoint[P] } = {
  "sidebar-widget": createSidebarWidgetScope,
  "sidebar-page": createSidebarPageScope,
  "thread-details-widget": createThreadDetailsWidgetScope,
  "right-panel-tab": createRightPanelTabScope,
  "settings-section": createSettingsSectionScope,
  "composer-button": createComposerButtonScope,
  "message-check": createMessageCheckScope,
  "message-action": createMessageActionScope,
  "composer-below": createThreadDetailsWidgetScope,
  "composer-above": createThreadDetailsWidgetScope,
  "thread-header": createThreadDetailsWidgetScope,
  "cite-button": createThreadDetailsWidgetScope,
  "thread-hover-widget": createThreadDetailsWidgetScope,
};

export function createScope<P extends ViewPointId>(point: P, input: unknown): ScopeByPoint[P] {
  return builders[point](input);
}
