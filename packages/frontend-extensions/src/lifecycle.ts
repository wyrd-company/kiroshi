// Hosts view contributions: mount, update, focus, disposal, failure and availability.
// Contribution errors are contained here and never reach the stock code that calls the host.
import { MOUNT_TIMEOUT_MS, REPORTED_MESSAGE_MAX_LENGTH } from "./contract.ts";
import type {
  ActiveTarget,
  ContributionState,
  FailureCode,
  HostByPoint,
  InsertComposerTextResult,
  ReadComposerTextResult,
  StartThreadResult,
  OperationCallOptions,
  OperationCallResult,
  ScopeByPoint,
  SendMessageResult,
  SettingsSnapshot,
  SettingsUpdateResult,
  UnavailableReason,
  ViewInstance,
  ViewPointId,
  ViewParts,
} from "./contract.ts";
import { codePointLength, promiseOf } from "./internal.ts";
import type { RegisteredContribution } from "./registry.ts";

export interface ContributionErrorEvent {
  readonly qualifiedId: string;
  /** `host` is an error thrown by the integration's own implementation of a host call. */
  readonly phase: "mount" | "update" | "focus" | "dispose" | "observe" | "check" | "host";
  readonly error: unknown;
}

export interface HostViewOptions<P extends ViewPointId> {
  /**
   * The host's container for this contribution. Each mount attempt receives its own empty child
   * element, which the host detaches when the attempt ends.
   */
  readonly element: HTMLElement;
  readonly scope: ScopeByPoint[P];
  /** The integration's implementation of the host calls. Calls after disposal or failure are dropped. */
  readonly host: HostByPoint[P];
  /** Bind DOM helpers to the document and lifetime of each mount attempt. */
  readonly createParts?: (document: Document, signal: AbortSignal) => ViewParts;
  readonly mountTimeoutMs?: number;
  readonly onStateChange?: (state: ContributionState) => void;
  /**
   * Called after the new state is reported when focus was inside the container as an attempt
   * ended, by failure, suspension, disposal or a remount, so the integration can move focus.
   */
  readonly onFocusLeave?: () => void;
  /** Receives contribution errors. Defaults to console.error. */
  readonly onError?: (event: ContributionErrorEvent) => void;
}

export interface HostedView<P extends ViewPointId> {
  readonly state: ContributionState;
  readonly scope: ScopeByPoint[P];
  update(scope: ScopeByPoint[P]): void;
  /** Focuses the mounted instance, or the element when the instance has no `focus`. */
  focus(): void;
  /** Disposes any instance and shows the reason until `resume`. */
  suspend(reason: UnavailableReason): void;
  resume(): void;
  /** Mounts again after a failure. */
  retry(): void;
  dispose(): void;
}

interface Attempt<P extends ViewPointId> {
  readonly controller: AbortController;
  /** The element this attempt mounts into, detached when the attempt ends. */
  readonly element: HTMLElement;
  live: boolean;
  instance: ViewInstance<P> | null;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** The host calls a contribution can make, other than `reportError`, which the host implements itself. */
const HOST_CALLS = ["openThread", "openPage", "openSettings", "openPanelTab", "openFile", "openLink", "notify", "navigate", "show", "close"] as const;

/** The settings writes a settings section can make. They answer with a result and never throw. */
const SETTINGS_CALLS = ["updateSettings", "resetSetting"] as const;

/** The message without surrounding whitespace, shortened to whole code points as the schema counts them. */
export function reportedMessage(message: unknown): string {
  const text = typeof message === "string" ? message.trim() : "";
  if (codePointLength(text) <= REPORTED_MESSAGE_MAX_LENGTH) return text;
  return `${Array.from(text).slice(0, REPORTED_MESSAGE_MAX_LENGTH - 1).join("")}…`;
}

export function focusIsWithin(element: HTMLElement): boolean {
  const active = element.ownerDocument?.activeElement ?? null;
  return active !== null && typeof element.contains === "function" && element.contains(active);
}

export function defaultErrorHandler(event: ContributionErrorEvent): void {
  console.error(`Kiroshi contribution ${event.qualifiedId} failed during ${event.phase}`, event.error);
}

/** The element an attempt mounts into: a layout-neutral child of the host's container. */
function attemptElement(container: HTMLElement, qualifiedId: string): HTMLElement {
  const element = container.ownerDocument.createElement("div");
  element.setAttribute("data-kiroshi-contribution", qualifiedId);
  element.setAttribute("style", "display: contents");
  container.append(element);
  return element;
}

export function hostView<P extends ViewPointId>(
  registered: RegisteredContribution<P>,
  options: HostViewOptions<P>,
): HostedView<P> {
  const container = options.element;
  const onError = options.onError ?? defaultErrorHandler;
  const timeoutMs = options.mountTimeoutMs ?? MOUNT_TIMEOUT_MS;
  // The mount the registry validated, called with the plugin's object as `this`.
  const validatedMount = registered.mount as unknown as (this: unknown, context: unknown) => unknown;
  const receiver = registered.contribution;
  let scope = options.scope;
  let state: ContributionState = { status: "mounting" };
  let attempt: Attempt<P> | null = null;
  let pendingUpdate = false;

  const raise = (phase: ContributionErrorEvent["phase"], error: unknown): void => {
    try {
      onError({ qualifiedId: registered.qualifiedId, phase, error });
    } catch {
      // A failing error handler must not reach stock code either.
    }
  };

  const setState = (next: ContributionState): void => {
    state = Object.freeze(next);
    try {
      options.onStateChange?.(state);
    } catch (error) {
      raise("host", error);
    }
  };

  const isCurrent = (current: Attempt<P>): boolean => current === attempt && current.live;

  /**
   * Calls a contribution callback. A throw, or a rejection of a returned promise, goes to the error
   * handler, and `onFailure` runs only if the attempt is still current.
   */
  const invoke = (current: Attempt<P>, phase: ContributionErrorEvent["phase"], call: () => unknown, onFailure?: () => void): void => {
    let result: unknown;
    try {
      result = call();
    } catch (error) {
      raise(phase, error);
      if (onFailure && isCurrent(current)) onFailure();
      return;
    }
    promiseOf(result)?.then(undefined, (error: unknown) => {
      raise(phase, error);
      if (onFailure && isCurrent(current)) onFailure();
    });
  };

  const disposeInstance = (current: Attempt<P>, instance: ViewInstance<P> | null | undefined): void => {
    if (!instance) return;
    invoke(current, "dispose", () => {
      const dispose = instance.dispose;
      return typeof dispose === "function" ? dispose.call(instance) : undefined;
    });
  };

  // Ends the current attempt: aborts its signal, disposes its instance and detaches its element.
  // Returns whether focus was inside the container, so the caller reports it after the new state.
  const teardown = (): boolean => {
    const current = attempt;
    if (current === null || !current.live) return false;
    const hadFocus = focusIsWithin(container);
    current.live = false;
    clearTimeout(current.timer);
    current.controller.abort();
    disposeInstance(current, current.instance);
    current.instance = null;
    current.element.remove();
    pendingUpdate = false;
    return hadFocus;
  };

  const leave = (hadFocus: boolean): void => {
    if (!hadFocus) return;
    try {
      options.onFocusLeave?.();
    } catch (error) {
      raise("host", error);
    }
  };

  const fail = (current: Attempt<P>, code: FailureCode, message?: string): void => {
    if (!isCurrent(current)) return;
    const hadFocus = teardown();
    setState(message === undefined ? { status: "failed", code } : { status: "failed", code, message });
    leave(hadFocus);
  };

  const guardedHost = (current: Attempt<P>): HostByPoint[P] => {
    const host = options.host as unknown as Record<string, unknown>;
    const guarded: Record<string, (...args: unknown[]) => unknown> = {
      reportError: (message: unknown) => {
        if (isCurrent(current)) fail(current, "reported", reportedMessage(message));
      },
    };
    if (registered.signInSignal) Object.assign(guarded, { signInSignal: registered.signInSignal });
    for (const name of HOST_CALLS) {
      const call = host[name];
      if (typeof call !== "function") continue;
      guarded[name] = (...args: unknown[]) => {
        if (!isCurrent(current)) return;
        try {
          call.apply(host, args);
        } catch (error) {
          raise("host", error);
        }
      };
    }
    for (const name of SETTINGS_CALLS) {
      const call = host[name];
      if (typeof call !== "function") continue;
      guarded[name] = async (...args: unknown[]): Promise<SettingsUpdateResult> => {
        if (!isCurrent(current)) return { ok: false, code: "disposed", message: "The settings section is no longer active." };
        try {
          return (await call.apply(host, args)) as SettingsUpdateResult;
        } catch (error) {
          raise("host", error);
          return { ok: false, code: "request_failed", message: "The settings could not be saved." };
        }
      };
    }
    const insertComposerText = host.insertComposerText;
    if (typeof insertComposerText === "function") {
      guarded.insertComposerText = (...args: unknown[]): InsertComposerTextResult => {
        if (!isCurrent(current)) return { ok: false, reason: "disposed" };
        try {
          return insertComposerText.apply(host, args) as InsertComposerTextResult;
        } catch (error) {
          raise("host", error);
          return { ok: false, reason: "not-accepting" };
        }
      };
    }
    const readComposerText = host.readComposerText;
    if (typeof readComposerText === "function") {
      guarded.readComposerText = (...args: unknown[]): ReadComposerTextResult => {
        if (!isCurrent(current)) return { ok: false, reason: "disposed" };
        try {
          return readComposerText.apply(host, args) as ReadComposerTextResult;
        } catch (error) {
          raise("host", error);
          return { ok: false, reason: "no-composer" };
        }
      };
    }
    const startThread = host.startThread;
    if (typeof startThread === "function") {
      guarded.startThread = async (...args: unknown[]): Promise<StartThreadResult> => {
        if (!isCurrent(current)) return { ok: false, reason: "disposed" };
        try {
          return (await startThread.apply(host, args)) as StartThreadResult;
        } catch (error) {
          raise("host", error);
          return { ok: false, reason: "failed" };
        }
      };
    }
    const modelName = host.modelName;
    if (typeof modelName === "function") {
      guarded.modelName = (...args: unknown[]): string | null => {
        if (!isCurrent(current)) return null;
        try {
          return modelName.apply(host, args) as string | null;
        } catch (error) {
          raise("host", error);
          return null;
        }
      };
    }
    const send = host.send;
    if (typeof send === "function") {
      guarded.send = async (...args: unknown[]): Promise<SendMessageResult> => {
        if (!isCurrent(current)) return { ok: false, reason: "disposed" };
        try {
          return (await send.apply(host, args)) as SendMessageResult;
        } catch (error) {
          raise("host", error);
          return { ok: false, reason: "not-sent" };
        }
      };
    }
    const callOperation = host.callOperation;
    if (typeof callOperation === "function") {
      guarded.callOperation = <Result = unknown>(operation: unknown, callOptions: unknown): Promise<OperationCallResult<Result>> => {
        if (!isCurrent(current)) {
          return Promise.reject(Object.assign(new Error("The contribution is no longer active."), { code: "cancelled" }));
        }
        const opts = (typeof callOptions === "object" && callOptions !== null ? callOptions : {}) as OperationCallOptions;
        const signal = opts.signal ? AbortSignal.any([current.controller.signal, opts.signal]) : current.controller.signal;
        try {
          return Promise.resolve(callOperation.call(host, operation, { ...opts, signal }) as PromiseLike<OperationCallResult<Result>>);
        } catch (error) {
          raise("host", error);
          return Promise.reject(error);
        }
      };
    }
    const activeTargets = host.activeTargets;
    if (typeof activeTargets === "function") {
      guarded.activeTargets = (): readonly ActiveTarget[] => {
        if (!isCurrent(current)) return Object.freeze([]);
        try {
          return activeTargets.call(host) as readonly ActiveTarget[];
        } catch (error) {
          raise("host", error);
          return Object.freeze([]);
        }
      };
    }
    const onActiveTargetsChange = host.onActiveTargetsChange;
    if (typeof onActiveTargetsChange === "function") {
      guarded.onActiveTargetsChange = (listener: unknown): (() => void) => {
        if (!isCurrent(current) || typeof listener !== "function") return () => {};
        let unsubscribe: (() => void) | undefined;
        try {
          const stop = onActiveTargetsChange.call(host, (targets: readonly ActiveTarget[]) => {
            if (!isCurrent(current)) return;
            try {
              (listener as (next: readonly ActiveTarget[]) => void)(targets);
            } catch (error) {
              raise("update", error);
            }
          });
          unsubscribe = typeof stop === "function" ? (stop as () => void) : undefined;
        } catch (error) {
          raise("host", error);
          return () => {};
        }
        const cleanup = () => {
          const stop = unsubscribe;
          unsubscribe = undefined;
          if (!stop) return;
          try {
            stop();
          } catch (error) {
            raise("host", error);
          }
        };
        current.controller.signal.addEventListener("abort", cleanup, { once: true });
        return cleanup;
      };
    }
    const getSettings = host.getSettings;
    if (typeof getSettings === "function") {
      guarded.getSettings = (): SettingsSnapshot | null => {
        if (!isCurrent(current)) return null;
        try {
          return getSettings.call(host) as SettingsSnapshot | null;
        } catch (error) {
          raise("host", error);
          return null;
        }
      };
    }
    const onSettingsChange = host.onSettingsChange;
    if (typeof onSettingsChange === "function") {
      guarded.onSettingsChange = (listener: unknown): (() => void) => {
        if (!isCurrent(current) || typeof listener !== "function") return () => {};
        let unsubscribe: (() => void) | undefined;
        try {
          const stop = onSettingsChange.call(host, (settings: SettingsSnapshot | null) => {
            if (!isCurrent(current)) return;
            try {
              (listener as (next: SettingsSnapshot | null) => void)(settings);
            } catch (error) {
              raise("update", error);
            }
          });
          unsubscribe = typeof stop === "function" ? (stop as () => void) : undefined;
        } catch (error) {
          raise("host", error);
          return () => {};
        }
        const cleanup = () => {
          const stop = unsubscribe;
          unsubscribe = undefined;
          if (!stop) return;
          try {
            stop();
          } catch (error) {
            raise("host", error);
          }
        };
        current.controller.signal.addEventListener("abort", cleanup, { once: true });
        return cleanup;
      };
    }
    const parts = options.createParts?.(current.element.ownerDocument, current.controller.signal) ?? options.host.parts;
    if (parts) Object.assign(guarded, { parts });
    return Object.freeze(guarded) as unknown as HostByPoint[P];
  };

  const deliverUpdate = (current: Attempt<P>): void => {
    const instance = current.instance;
    let update: unknown;
    try {
      update = instance?.update;
    } catch (error) {
      raise("update", error);
      fail(current, "update-failed");
      return;
    }
    if (typeof update === "function") {
      const next = scope;
      invoke(current, "update", () => update.call(instance, next), () => fail(current, "update-failed"));
      return;
    }
    const hadFocus = teardown();
    mount();
    leave(hadFocus);
  };

  const settle = (current: Attempt<P>, result: unknown): void => {
    const instance = (typeof result === "object" && result !== null ? result : {}) as ViewInstance<P>;
    if (!isCurrent(current)) {
      disposeInstance(current, instance);
      return;
    }
    clearTimeout(current.timer);
    current.instance = instance;
    setState({ status: "mounted" });
    if (pendingUpdate && isCurrent(current)) {
      pendingUpdate = false;
      deliverUpdate(current);
    }
  };

  const mount = (): void => {
    const current: Attempt<P> = {
      controller: new AbortController(),
      element: attemptElement(container, registered.qualifiedId),
      live: true,
      instance: null,
      timer: undefined,
    };
    attempt = current;
    setState({ status: "mounting" });
    let result: unknown;
    try {
      result = validatedMount.call(receiver, { element: current.element, scope, signal: current.controller.signal, host: guardedHost(current) });
    } catch (error) {
      raise("mount", error);
      fail(current, "mount-failed");
      return;
    }
    const pending = promiseOf(result);
    if (pending === null) {
      settle(current, result);
      return;
    }
    current.timer = setTimeout(() => {
      if (isCurrent(current) && state.status === "mounting") fail(current, "mount-timeout");
    }, timeoutMs);
    pending.then(
      (instance) => settle(current, instance),
      (error: unknown) => {
        raise("mount", error);
        fail(current, "mount-failed");
      },
    );
  };

  mount();

  return {
    get state() {
      return state;
    },
    get scope() {
      return scope;
    },
    update(next) {
      if (state.status === "disposed") return;
      scope = next;
      const current = attempt;
      if (current === null || !current.live) return;
      if (state.status === "mounting") {
        pendingUpdate = true;
        return;
      }
      deliverUpdate(current);
    },
    focus() {
      const current = attempt;
      if (state.status !== "mounted" || current === null || !current.live) return;
      const instance = current.instance;
      let focus: unknown;
      try {
        focus = instance?.focus;
      } catch (error) {
        raise("focus", error);
      }
      if (typeof focus === "function") {
        invoke(current, "focus", () => focus.call(instance));
        return;
      }
      if (!container.hasAttribute("tabindex")) container.setAttribute("tabindex", "-1");
      container.focus();
    },
    suspend(reason) {
      if (state.status === "disposed") return;
      const hadFocus = teardown();
      setState({ status: "unavailable", reason });
      leave(hadFocus);
    },
    resume() {
      if (state.status === "unavailable") mount();
    },
    retry() {
      if (state.status === "failed") mount();
    },
    dispose() {
      if (state.status === "disposed") return;
      const hadFocus = teardown();
      setState({ status: "disposed" });
      leave(hadFocus);
    },
  };
}
