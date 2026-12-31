// The author-facing members of backend contract 1.6. These describe exports, not a runtime adapter.
import type { PluginConfigurationSchema } from "./configuration.ts";
import type { BackendEntryPoint, FrontendEntryPoint, ManifestConnection } from "./packages.ts";
import type {
  AccountRead,
  AccountReadResult,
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
  StateReadResult,
  StateWrite,
  StateWriteResult,
  T3CodeThreadRef,
  ThreadRead,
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

/** The Controller allows five seconds for the answer. It supplies proposed effective values before saving changes to this plugin's settings, otherwise the current ones, plus owner settings. */
export type CheckSetup = (context: { readonly settings: Settings; readonly owner: Settings }) => Awaitable<SetupAnswer>;

/** Calls the same host operations as tag 1 of invoke. */
export interface ToolHost {
  (operation: SetupChanged["operation"], input: SetupChanged["input"]): Promise<Record<string, never>>;
  (operation: AccountRead["operation"], input: AccountRead["input"]): Promise<AccountReadResult>;
  (operation: "state.read", input: StateRead): Promise<StateReadResult>;
  (operation: "state.write", input: StateWrite): Promise<StateWriteResult>;
  (operation: "thread.read", input: ThreadRead): Promise<JsonValue>;
  (operation: Exclude<HostOperationName, "state.read" | "state.write" | "setup.changed" | "account.read" | "thread.read">, input: JsonValue): Promise<JsonValue>;
}

export interface PluginTool extends ExportedTool {
  run(input: Readonly<Record<string, JsonValue>>, context: {
    readonly thread: T3CodeThreadRef;
    readonly server: AgentTarget;
    readonly kiroshi: ToolHost;
    /** Ends the call with an error in your own words. The agent reads them, and nothing of any other error. */
    readonly fail: (message: string) => never;
  }): Awaitable<JsonValue | void>;
}

/** A server lists these exports only when uses includes agent.tools. */
export type PluginTools = readonly PluginTool[] | ((context: { readonly settings: Settings }) => Awaitable<readonly PluginTool[]>);
