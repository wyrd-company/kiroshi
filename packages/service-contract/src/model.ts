// The Controller's records that the contract's rules read. These are not wire values: an
// implementation keeps its records however it likes and presents them in this form to the
// rules and to the conformance fixtures. Wire values come from schema.generated.ts.
import type {
  AccessName,
  AgentState,
  AuthenticationReason,
  BackendRuntime,
  Binding,
  CallerKind,
  AuthSessionId,
  EnvironmentId,
  Identifier,
  Name,
  OperationDescriptor,
  OperationName,
  PluginId,
  PackageVersion,
  PlaceKind,
  PluginVersion,
  Policy,
  RecordedSession,
  Revision,
  Runtime,
  RuntimeRequirements,
  ServerIdentity,
  ServerState,
  Store,
  ThreadRef,
} from "./schema.generated.ts";

/** One trusted version of an installed plugin. */
export interface PluginRelease {
  readonly version: PackageVersion;
  /** The backend's runtime, or null for a plugin with only a browser bundle: its placement decides who loads the bundle and runs no code on the target. */
  readonly runtime: BackendRuntime | null;
  readonly requirements: RuntimeRequirements;
  /** The kinds of target the plugin is meant to run on, which an `everywhere` binding keeps to. */
  readonly places: readonly PlaceKind[];
  readonly operations: readonly OperationDescriptor[];
  /** Set while an owner's revocation of trust in it stands: no target runs it, and no window loads it. */
  readonly revoked?: true;
}

/** An installed, trusted plugin. `version` is its pin; `releases` holds every trusted version kept, including the pin. */
export interface InstalledPlugin {
  readonly pluginId: PluginId;
  readonly version: PackageVersion;
  readonly releases: readonly PluginRelease[];
}

/** A target's own runtime facts: what it runs on, the role stores its account can read and the plugin versions it reports active. */
export interface TargetFacts {
  readonly runtime?: Runtime;
  readonly reach: readonly Store[];
  readonly active: readonly PluginVersion[];
}

export interface AgentModel extends TargetFacts {
  readonly agentId: Name;
  /** Optional human-readable Agent name configured by a service owner. */
  readonly name?: string;
  readonly state: AgentState;
  /** The approved server identity, or for a pending Agent the identity its server's public descriptor gave. */
  readonly server: ServerIdentity;
  readonly tags: readonly Name[];
  readonly connected: boolean;
  /** Whether the Agent acknowledged the current revision since its connection opened. */
  readonly reconciled: boolean;
  readonly serverState: ServerState;
  /** The identity the Agent's authenticated server connection reported when it differed from the approved one. */
  readonly observedServer?: ServerIdentity;
  /** The revision the Agent last acknowledged. */
  readonly acknowledgedRevision?: Revision;
}

export interface ControllerModel {
  readonly revision: Revision;
  /** Users who are service owners. */
  readonly owners: readonly Identifier[];
  readonly controller: TargetFacts & { readonly runtime: Runtime };
  /** The role stores an owner last confirmed for each target, with a change of roles or with a list that named them, keyed `controller` or by Agent ID. A target with no entry has its own role's store confirmed. */
  readonly confirmedReach: Readonly<Record<string, readonly Store[]>>;
  /**
   * The plugins an owner confirmed on each target, keyed the same way. `applyChange` and `addPlugin`
   * keep it. Records from before it existed have none, and every plugin that runs on its target
   * counts as confirmed there.
   */
  readonly confirmedPlaces?: Readonly<Record<string, readonly PluginId[]>>;
  readonly plugins: readonly InstalledPlugin[];
  readonly policies: readonly Policy[];
  readonly bindings: readonly Binding[];
  readonly agents: readonly AgentModel[];
  /** Every live pairing, by user, server and holder. */
  readonly pairings: readonly PairingModel[];
  /** The stock sessions of ended pairings, with what Kiroshi knows of each. */
  readonly sessions: readonly RecordedSession[];
}

/** A pairing as the Controller records it: one user, one server and one holder. */
export interface PairingModel {
  readonly pairingId: Identifier;
  readonly userId: Identifier;
  readonly environmentId: EnvironmentId;
  /** The stock client session's ID, which the holder read at pairing. */
  readonly sessionId: AuthSessionId;
  /** `controller`, or the ID of the Agent that holds the pairing's session. */
  readonly holder: "controller" | Name;
}

/** A tool a thread session is approved for: one plugin's registered MCP tool, by the name its operation declares. */
export interface ToolGrant {
  readonly pluginId: PluginId;
  readonly tool: OperationName;
}

/** An authenticated (or not) caller, with what the Controller knows of it when it decides a call. */
export interface CallerModel {
  /** `agent` is a coding agent's call from its thread, which has no person. */
  readonly kind: CallerKind | "agent";
  /** The person who began the call, or whose job it is. Absent for what a thread or the team does by itself. */
  readonly userId?: Identifier;
  /** A thread session's own ID. Calls are keyed by it, so a thread session cannot reach its user's other calls. */
  readonly sessionId?: Identifier;
  /** `ok`, or why the credential was not accepted. */
  readonly authentication: "ok" | AuthenticationReason;
  /** Plugins enabled in the caller's effective configuration. */
  readonly enabled: readonly PluginId[];
  /** The caller's permission grants, by plugin. */
  readonly grants: Readonly<Record<PluginId, readonly AccessName[]>>;
  readonly pairings: readonly PairingModel[];
  /** A thread session's approved thread, or the thread that an agent or a trigger acts for. */
  readonly thread?: ThreadRef;
  /** A thread session's approved tools. */
  readonly tools?: readonly ToolGrant[];
}

/** A caller that is a person, or acts with a person's session. */
export interface PersonCallerModel extends CallerModel {
  readonly kind: CallerKind;
  readonly userId: Identifier;
}
