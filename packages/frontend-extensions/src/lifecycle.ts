// Hosts view contributions: mount, update, focus, disposal, failure and availability.
// Contribution errors are contained here and never reach the stock code that calls the host.
import { MOUNT_TIMEOUT_MS, REPORTED_MESSAGE_MAX_LENGTH } from "./contract.ts";
import type {
  ContributionState,
  FailureCode,
  HostByPoint,
  ScopeByPoint,
  UnavailableReason,
  ViewInstance,
  ViewPointId,
} from "./contract.ts";
import type { RegisteredContribution } from "./registry.ts";

export interface ContributionErrorEvent {
  readonly qualifiedId: string;
  /** `host` is an error thrown by the integration's own implementation of a host call. */
  readonly phase: "mount" | "update" | "focus" | "dispose" | "observe" | "host";
  readonly error: unknown;
}

export interface HostViewOptions<P extends ViewPointId> {
  /** An empty element owned by the host. */
  readonly element: HTMLElement;
  readonly scope: ScopeByPoint[P];
  /** The integration's implementation of the host calls. Calls after disposal or failure are dropped. */
  readonly host: HostByPoint[P];
  readonly mountTimeoutMs?: number;
  readonly onStateChange?: (state: ContributionState) => void;
  /**
   * Called after the new state is reported when focus was inside the element as it was emptied,
   * by failure, suspension, disposal or a remount, so the integration can move focus.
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
  live: boolean;
  instance: ViewInstance<P> | null;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** The host calls a contribution can make, other than `reportError`, which the host implements itself. */
const HOST_CALLS = ["openThread", "openPage", "navigate", "close"] as const;

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as { then?: unknown }).then === "function";
}

export function reportedMessage(message: unknown): string {
  const text = typeof message === "string" ? message.trim() : "";
  return text.length > REPORTED_MESSAGE_MAX_LENGTH ? `${text.slice(0, REPORTED_MESSAGE_MAX_LENGTH - 1)}…` : text;
}

export function focusIsWithin(element: HTMLElement): boolean {
  const active = element.ownerDocument?.activeElement ?? null;
  return active !== null && typeof element.contains === "function" && element.contains(active);
}

export function defaultErrorHandler(event: ContributionErrorEvent): void {
  console.error(`Kiroshi contribution ${event.qualifiedId} failed during ${event.phase}`, event.error);
}

export function hostView<P extends ViewPointId>(
  registered: RegisteredContribution<P>,
  options: HostViewOptions<P>,
): HostedView<P> {
  const { element } = options;
  const onError = options.onError ?? defaultErrorHandler;
  const timeoutMs = options.mountTimeoutMs ?? MOUNT_TIMEOUT_MS;
  const contribution = registered.contribution as unknown as {
    mount(context: unknown): unknown;
  };
  let scope = options.scope;
  let state: ContributionState = { status: "mounting" };
  let attempt: Attempt<P> | null = null;
  let pendingUpdate = false;

  const setState = (next: ContributionState): void => {
    state = Object.freeze(next);
    options.onStateChange?.(state);
  };

  const raise = (phase: ContributionErrorEvent["phase"], error: unknown): void => {
    try {
      onError({ qualifiedId: registered.qualifiedId, phase, error });
    } catch {
      // A failing error handler must not reach stock code either.
    }
  };

  const disposeInstance = (instance: ViewInstance<P> | null | undefined): void => {
    if (!instance || typeof instance.dispose !== "function") return;
    try {
      instance.dispose();
    } catch (error) {
      raise("dispose", error);
    }
  };

  // Ends the current attempt: aborts its signal, disposes its instance and empties the element.
  // Returns whether focus was inside the element, so the caller reports it after the new state.
  const teardown = (): boolean => {
    const current = attempt;
    if (current === null || !current.live) return false;
    const hadFocus = focusIsWithin(element);
    current.live = false;
    clearTimeout(current.timer);
    current.controller.abort();
    disposeInstance(current.instance);
    current.instance = null;
    element.replaceChildren();
    pendingUpdate = false;
    return hadFocus;
  };

  const leave = (hadFocus: boolean): void => {
    if (hadFocus) options.onFocusLeave?.();
  };

  const fail = (current: Attempt<P>, code: FailureCode, message?: string): void => {
    if (current !== attempt || !current.live) return;
    const hadFocus = teardown();
    setState(message === undefined ? { status: "failed", code } : { status: "failed", code, message });
    leave(hadFocus);
  };

  const guardedHost = (current: Attempt<P>): HostByPoint[P] => {
    const host = options.host as unknown as Record<string, unknown>;
    const guarded: Record<string, (...args: unknown[]) => void> = {
      reportError: (message: unknown) => {
        if (current === attempt && current.live) fail(current, "reported", reportedMessage(message));
      },
    };
    for (const name of HOST_CALLS) {
      const call = host[name];
      if (typeof call !== "function") continue;
      guarded[name] = (...args: unknown[]) => {
        if (current !== attempt || !current.live) return;
        try {
          call.apply(host, args);
        } catch (error) {
          raise("host", error);
        }
      };
    }
    return Object.freeze(guarded) as unknown as HostByPoint[P];
  };

  const deliverUpdate = (current: Attempt<P>): void => {
    const instance = current.instance;
    if (instance && typeof instance.update === "function") {
      try {
        instance.update(scope);
      } catch (error) {
        raise("update", error);
        fail(current, "update-failed");
      }
      return;
    }
    const hadFocus = teardown();
    mount();
    leave(hadFocus);
  };

  const settle = (current: Attempt<P>, result: unknown): void => {
    const instance = (typeof result === "object" && result !== null ? result : {}) as ViewInstance<P>;
    if (current !== attempt || !current.live) {
      disposeInstance(instance);
      return;
    }
    clearTimeout(current.timer);
    current.instance = instance;
    setState({ status: "mounted" });
    if (pendingUpdate) {
      pendingUpdate = false;
      deliverUpdate(current);
    }
  };

  const mount = (): void => {
    const current: Attempt<P> = { controller: new AbortController(), live: true, instance: null, timer: undefined };
    attempt = current;
    setState({ status: "mounting" });
    let result: unknown;
    try {
      result = contribution.mount({ element, scope, signal: current.controller.signal, host: guardedHost(current) });
    } catch (error) {
      raise("mount", error);
      fail(current, "mount-failed");
      return;
    }
    if (!isPromiseLike(result)) {
      settle(current, result);
      return;
    }
    current.timer = setTimeout(() => {
      if (current === attempt && current.live && state.status === "mounting") fail(current, "mount-timeout");
    }, timeoutMs);
    result.then(
      (instance) => settle(current, instance),
      (error: unknown) => {
        if (current !== attempt || !current.live) return;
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
      if (instance && typeof instance.focus === "function") {
        try {
          instance.focus();
          return;
        } catch (error) {
          raise("focus", error);
        }
      }
      if (!element.hasAttribute("tabindex")) element.setAttribute("tabindex", "-1");
      element.focus();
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
