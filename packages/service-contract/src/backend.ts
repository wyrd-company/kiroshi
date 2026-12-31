// The author-facing members of backend contract 1.6. These describe exports, not a runtime adapter.
import type { PluginConfigurationSchema } from "./configuration.ts";
import type { BackendEntryPoint, FrontendEntryPoint, ManifestConnection } from "./packages.ts";
import type {
  AgentTarget,
  ExportedTool,
  HostOperationName,
  JsonValue,
  OperationDescriptor,
  PlaceKind,
  PluginDisclosure,
  PluginId,
  SetupChanged,
  SetupAnswer,
  StateRead,
  StateWrite,
  ThreadRef,
  VersionRange,
} from "./schema.generated.ts";

type BackendManifest = Omit<BackendEntryPoint, "backendContract" | "operations" | "requires"> & {
  readonly backendContract: "1.6";
  readonly requires?: BackendEntryPoint["requires"];
  readonly operations: readonly Omit<OperationDescriptor, "pluginId" | "version" | "tool">[];
};

/** The kiroshi member of package.json in the single-list format. */
export type PluginManifest = PluginDisclosure & {
  readonly pluginId: PluginId;
  readonly hostApi: VersionRange;
  readonly configuration?: PluginConfigurationSchema;
  readonly dependencies?: Readonly<Record<PluginId, VersionRange>>;
  readonly places?: readonly PlaceKind[];
  readonly connections?: readonly ManifestConnection[];
} & (
  | { readonly frontend: FrontendEntryPoint; readonly backend?: BackendManifest }
  | { readonly backend: BackendManifest; readonly frontend?: FrontendEntryPoint }
);

type Settings = Readonly<Record<string, JsonValue>>;
type Awaitable<T> = T | PromiseLike<T>;

/** The Controller supplies this person's effective values and the plugin's owner settings. */
export type CheckSetup = (context: { readonly settings: Settings; readonly owner: Settings }) => Awaitable<SetupAnswer>;

/** Calls the same host operations as tag 1 of invoke. */
export interface ToolHost {
  (operation: SetupChanged["operation"], input: SetupChanged["input"]): Promise<Record<string, never>>;
  (operation: "state.read", input: StateRead): Promise<{ readonly key: string; readonly exists: boolean; readonly value: JsonValue }>;
  (operation: "state.write", input: StateWrite): Promise<{ readonly key: string; readonly written: true }>;
  (operation: Exclude<HostOperationName, "state.read" | "state.write">, input: JsonValue): Promise<JsonValue>;
}

export interface PluginTool extends ExportedTool {
  run(input: Readonly<Record<string, JsonValue>>, context: {
    readonly thread: ThreadRef;
    readonly server: AgentTarget;
    readonly kiroshi: ToolHost;
  }): Awaitable<JsonValue>;
}

/** A server lists tools from the team settings that apply there. */
export type PluginTools = readonly PluginTool[] | ((context: { readonly settings: Settings }) => Awaitable<readonly PluginTool[]>);
