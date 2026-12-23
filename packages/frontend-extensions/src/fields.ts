// Thread fields: value validation, display text, grouping, filtering and the field host.
import { FIELD_TEXT_MAX_LENGTH, MOUNT_TIMEOUT_MS } from "./contract.ts";
import type {
  ActiveTarget,
  ContributionState,
  FailureCode,
  FieldContext,
  FieldEntry,
  FieldFilter,
  FieldObserver,
  FieldValue,
  OperationCallOptions,
  OperationCallResult,
  SettingsSnapshot,
  ThreadRef,
  UnavailableReason,
} from "./contract.ts";
import { codePointLength, promiseOf } from "./internal.ts";
import { defaultErrorHandler, reportedMessage } from "./lifecycle.ts";
import type { ContributionErrorEvent } from "./lifecycle.ts";
import type { RegisteredField } from "./registry.ts";
import { createThreadRef, threadKey } from "./scope.ts";

type FieldShape = Pick<RegisteredField, "valueType" | "choices" | "title">;

/** True when `value` is valid for the field. `null` is always valid and means no value. */
export function isValidFieldValue(field: Pick<RegisteredField, "valueType" | "choices">, value: unknown): value is FieldValue {
  if (value === null) return true;
  switch (field.valueType) {
    case "text":
      return typeof value === "string" && codePointLength(value) <= FIELD_TEXT_MAX_LENGTH;
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "choice":
      return typeof value === "string" && (field.choices ?? []).some((choice) => choice.value === value);
  }
}

export interface FieldTextOptions {
  /** A BCP 47 locale for number formatting and text collation. Defaults to the runtime's locale. */
  readonly locale?: string;
}

/** The text a thread row shows for the value, or null when it shows nothing. */
export function fieldDisplayText(field: FieldShape, value: FieldValue | undefined, options: FieldTextOptions = {}): string | null {
  if (value === null || value === undefined || !isValidFieldValue(field, value)) return null;
  switch (field.valueType) {
    case "text":
      return value as string;
    case "number":
      return new Intl.NumberFormat(options.locale).format(value as number);
    case "boolean":
      return value === true ? field.title : null;
    case "choice":
      return (field.choices ?? []).find((choice) => choice.value === value)?.label ?? null;
  }
}

export interface FieldGroup {
  /** `none` for the group of rows without a value, otherwise `value:` and the JSON value. */
  readonly key: string;
  readonly value: FieldValue;
  readonly label: string;
  readonly threads: readonly ThreadRef[];
}

export interface FieldGroupOptions extends FieldTextOptions {
  /** Labels the integration localizes. Defaults are English. */
  readonly labels?: { readonly yes?: string; readonly no?: string; readonly none?: string };
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Groups rows by value. Rows keep their given order within a group. Choice groups follow the
 * declared choices, booleans put true first, numbers ascend, text follows the locale's collation
 * with code point order breaking ties, and rows without a value form the last group.
 */
export function groupThreadsByField(
  field: FieldShape,
  threads: readonly ThreadRef[],
  valueOf: (thread: ThreadRef) => FieldValue | undefined,
  options: FieldGroupOptions = {},
): readonly FieldGroup[] {
  const groups = new Map<string, { value: FieldValue; threads: ThreadRef[] }>();
  for (const thread of threads) {
    const raw = valueOf(thread);
    const value = raw === undefined || !isValidFieldValue(field, raw) ? null : raw;
    const key = value === null ? "none" : `value:${JSON.stringify(value)}`;
    const group = groups.get(key) ?? { value, threads: [] };
    group.threads.push(thread);
    groups.set(key, group);
  }
  const collator = new Intl.Collator(options.locale);
  const choiceIndex = (value: FieldValue): number => (field.choices ?? []).findIndex((choice) => choice.value === value);
  const rank = (a: FieldValue, b: FieldValue): number => {
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    switch (field.valueType) {
      case "choice":
        return choiceIndex(a) - choiceIndex(b);
      case "boolean":
        return a === b ? 0 : a === true ? -1 : 1;
      case "number":
        return (a as number) - (b as number);
      case "text":
        return collator.compare(a as string, b as string) || compareCodePoints(a as string, b as string);
    }
  };
  const labels = { yes: "Yes", no: "No", none: "No value", ...options.labels };
  return [...groups.entries()]
    .sort(([, a], [, b]) => rank(a.value, b.value))
    .map(([key, group]) =>
      Object.freeze({
        key,
        value: group.value,
        label:
          group.value === null
            ? labels.none
            : field.valueType === "boolean"
              ? group.value === true
                ? labels.yes
                : labels.no
              : (fieldDisplayText(field, group.value, options) ?? labels.none),
        threads: Object.freeze(group.threads),
      }),
    );
}

const OPERATORS: Readonly<Record<RegisteredField["valueType"], readonly FieldFilter["op"][]>> = {
  text: ["has-value", "no-value", "equals", "contains"],
  number: ["has-value", "no-value", "eq", "lt", "lte", "gt", "gte"],
  boolean: ["has-value", "no-value", "is"],
  choice: ["has-value", "no-value", "in"],
};

/** The filter operators a field of this value type accepts. */
export function fieldFilterOperators(field: Pick<RegisteredField, "valueType">): readonly FieldFilter["op"][] {
  return OPERATORS[field.valueType];
}

export function isValidFieldFilter(field: Pick<RegisteredField, "valueType" | "choices">, filter: unknown): filter is FieldFilter {
  if (typeof filter !== "object" || filter === null) return false;
  const candidate = filter as Record<string, unknown>;
  if (!OPERATORS[field.valueType].includes(candidate.op as FieldFilter["op"])) return false;
  switch (candidate.op) {
    case "has-value":
    case "no-value":
      return true;
    case "equals":
    case "contains":
      return typeof candidate.value === "string";
    case "eq":
    case "lt":
    case "lte":
    case "gt":
    case "gte":
      return typeof candidate.value === "number" && Number.isFinite(candidate.value);
    case "is":
      return typeof candidate.value === "boolean";
    case "in":
      return Array.isArray(candidate.values) && candidate.values.every((value) => isValidFieldValue(field, value) && value !== null);
    default:
      return false;
  }
}

/**
 * True when a row with `value` passes the filter. An invalid filter, or a field that is not
 * available, passes every row, so a broken field never hides stock rows.
 */
export function matchesFieldFilter(
  field: Pick<RegisteredField, "valueType" | "choices">,
  value: FieldValue | undefined,
  filter: FieldFilter,
): boolean {
  if (!isValidFieldFilter(field, filter)) return true;
  const actual = value === undefined || !isValidFieldValue(field, value) ? null : value;
  switch (filter.op) {
    case "has-value":
      return actual !== null;
    case "no-value":
      return actual === null;
    case "equals":
      return actual === filter.value;
    case "contains":
      return typeof actual === "string" && actual.toLowerCase().includes(filter.value.toLowerCase());
    case "eq":
      return actual === filter.value;
    case "lt":
      return typeof actual === "number" && actual < filter.value;
    case "lte":
      return typeof actual === "number" && actual <= filter.value;
    case "gt":
      return typeof actual === "number" && actual > filter.value;
    case "gte":
      return typeof actual === "number" && actual >= filter.value;
    case "is":
      return actual === filter.value;
    case "in":
      return typeof actual === "string" && filter.values.includes(actual);
  }
}

// The field host

export interface HostFieldOptions {
  /** The rows the sidebar lists. */
  readonly threads: readonly ThreadRef[];
  /** Called with every value change, including clearing on failure, suspension and disposal. */
  readonly onValues?: (values: ReadonlyMap<string, FieldValue>) => void;
  readonly onStateChange?: (state: ContributionState) => void;
  readonly onError?: (event: ContributionErrorEvent) => void;
  /** How long an asynchronous `observe` may take to settle. Defaults to MOUNT_TIMEOUT_MS. */
  readonly mountTimeoutMs?: number;
  /** Calls a published Kiroshi plugin operation through the host runtime. */
  readonly callOperation?: <Result = unknown>(operation: string, options: OperationCallOptions) => Promise<OperationCallResult<Result>>;
  /** Returns the targets where this field's plugin is currently active. */
  readonly activeTargets?: () => readonly ActiveTarget[];
  /** Subscribes to live changes in the targets where this plugin is active. */
  readonly onActiveTargetsChange?: (listener: (targets: readonly ActiveTarget[]) => void) => () => void;
  /** Returns this plugin's current effective settings snapshot, or null while configuration has not loaded. */
  readonly getSettings?: () => SettingsSnapshot | null;
  /** Subscribes to live changes in this plugin's effective settings. */
  readonly onSettingsChange?: (listener: (settings: SettingsSnapshot | null) => void) => () => void;
}

export interface HostedField {
  readonly field: RegisteredField;
  readonly state: ContributionState;
  /** Values keyed by `threadKey`. */
  readonly values: ReadonlyMap<string, FieldValue>;
  value(thread: ThreadRef): FieldValue | undefined;
  update(threads: readonly ThreadRef[]): void;
  suspend(reason: UnavailableReason): void;
  resume(): void;
  retry(): void;
  dispose(): void;
}

interface Observation {
  readonly controller: AbortController;
  live: boolean;
  observer: FieldObserver | null;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export function hostThreadField(registered: RegisteredField, options: HostFieldOptions): HostedField {
  const onError = options.onError ?? defaultErrorHandler;
  const timeoutMs = options.mountTimeoutMs ?? MOUNT_TIMEOUT_MS;
  // The observe the registry validated, called with the plugin's object as `this`.
  const validatedObserve = registered.observe;
  const receiver = registered.contribution;
  let threads = Object.freeze(options.threads.map(createThreadRef));
  let listed = new Set(threads.map(threadKey));
  let values = new Map<string, FieldValue>();
  let state: ContributionState = { status: "mounting" };
  let observation: Observation | null = null;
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
  const publish = (): void => {
    try {
      options.onValues?.(values);
    } catch (error) {
      raise("host", error);
    }
  };
  const isCurrent = (current: Observation): boolean => current === observation && current.live;

  /** Calls a field callback, treating a throw and a rejected returned promise alike. */
  const invoke = (current: Observation, phase: ContributionErrorEvent["phase"], call: () => unknown, onFailure?: () => void): void => {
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

  const disposeObserver = (current: Observation, observer: FieldObserver | null | undefined): void => {
    if (!observer) return;
    invoke(current, "dispose", () => {
      const dispose = observer.dispose;
      return typeof dispose === "function" ? dispose.call(observer) : undefined;
    });
  };

  const teardown = (): void => {
    const current = observation;
    if (current === null || !current.live) return;
    current.live = false;
    clearTimeout(current.timer);
    current.controller.abort();
    disposeObserver(current, current.observer);
    current.observer = null;
    pendingUpdate = false;
    if (values.size > 0) {
      values = new Map();
      publish();
    }
  };

  const fail = (current: Observation, code: FailureCode, message?: string): void => {
    if (!isCurrent(current)) return;
    teardown();
    setState(message === undefined ? { status: "failed", code } : { status: "failed", code, message });
  };

  const sinkFor = (current: Observation) =>
    Object.freeze({
      set(entries: readonly FieldEntry[]): void {
        if (!isCurrent(current)) return;
        const next = new Map(values);
        try {
          if (!Array.isArray(entries)) {
            fail(current, "invalid-field-value");
            return;
          }
          const length = entries.length;
          for (let index = 0; index < length; index += 1) {
            const entry: unknown = entries[index];
            const candidate = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
            const key = threadKey(createThreadRef(candidate.thread));
            // An entry for a thread that is no longer listed is stale, whatever its value.
            if (!listed.has(key)) continue;
            const value = candidate.value;
            if (!isValidFieldValue(registered, value)) {
              fail(current, "invalid-field-value");
              return;
            }
            next.set(key, value);
          }
        } catch {
          fail(current, "invalid-field-value");
          return;
        }
        values = next;
        publish();
      },
      fail(message: string): void {
        fail(current, "reported", reportedMessage(message));
      },
    });

  const deliverUpdate = (current: Observation): void => {
    const observer = current.observer;
    let update: unknown;
    try {
      update = observer?.update;
    } catch (error) {
      raise("update", error);
      fail(current, "update-failed");
      return;
    }
    if (typeof update === "function") {
      const next = threads;
      invoke(current, "update", () => update.call(observer, next), () => fail(current, "update-failed"));
      return;
    }
    teardown();
    observe();
  };

  const settle = (current: Observation, result: unknown): void => {
    const observer = (typeof result === "object" && result !== null ? result : {}) as FieldObserver;
    if (!isCurrent(current)) {
      disposeObserver(current, observer);
      return;
    }
    clearTimeout(current.timer);
    current.observer = observer;
    setState({ status: "mounted" });
    if (pendingUpdate && isCurrent(current)) {
      pendingUpdate = false;
      deliverUpdate(current);
    }
  };

  const contextFor = (current: Observation): FieldContext => {
    const callOperation = typeof options.callOperation === "function" ? options.callOperation : undefined;
    const readTargets = typeof options.activeTargets === "function" ? options.activeTargets : undefined;
    const subscribeTargets = typeof options.onActiveTargetsChange === "function" ? options.onActiveTargetsChange : undefined;
    const readSettings = typeof options.getSettings === "function" ? options.getSettings : undefined;
    const subscribeSettings = typeof options.onSettingsChange === "function" ? options.onSettingsChange : undefined;
    return Object.freeze({
      threads,
      sink: sinkFor(current),
      signal: current.controller.signal,
      ...(callOperation === undefined
        ? {}
        : {
            callOperation<Result = unknown>(operation: string, callOptions: OperationCallOptions): Promise<OperationCallResult<Result>> {
              if (!isCurrent(current)) {
                return Promise.reject(Object.assign(new Error("The thread field is no longer active."), { code: "cancelled" }));
              }
              const signal = callOptions.signal ? AbortSignal.any([current.controller.signal, callOptions.signal]) : current.controller.signal;
              try {
                return Promise.resolve(callOperation<Result>(operation, { ...callOptions, signal }));
              } catch (error) {
                raise("host", error);
                return Promise.reject(error);
              }
            },
          }),
      ...(readTargets === undefined
        ? {}
        : {
            activeTargets() {
              if (!isCurrent(current)) return Object.freeze([]);
              try {
                return readTargets();
              } catch (error) {
                raise("host", error);
                return Object.freeze([]);
              }
            },
          }),
      ...(subscribeTargets === undefined
        ? {}
        : {
            onActiveTargetsChange(listener: (targets: readonly ActiveTarget[]) => void) {
              if (!isCurrent(current) || typeof listener !== "function") return () => {};
              let unsubscribe: (() => void) | undefined;
              try {
                const stop = subscribeTargets((targets) => {
                  if (!isCurrent(current)) return;
                  try {
                    listener(targets);
                  } catch (error) {
                    raise("update", error);
                  }
                });
                unsubscribe = typeof stop === "function" ? stop : undefined;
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
            },
          }),
      ...(readSettings === undefined
        ? {}
        : {
            getSettings() {
              if (!isCurrent(current)) return null;
              try {
                return readSettings();
              } catch (error) {
                raise("host", error);
                return null;
              }
            },
          }),
      ...(subscribeSettings === undefined
        ? {}
        : {
            onSettingsChange(listener: (settings: SettingsSnapshot | null) => void) {
              if (!isCurrent(current) || typeof listener !== "function") return () => {};
              let unsubscribe: (() => void) | undefined;
              try {
                const stop = subscribeSettings((settings) => {
                  if (!isCurrent(current)) return;
                  try {
                    listener(settings);
                  } catch (error) {
                    raise("update", error);
                  }
                });
                unsubscribe = typeof stop === "function" ? stop : undefined;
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
            },
          }),
    });
  };

  const observe = (): void => {
    const current: Observation = { controller: new AbortController(), live: true, observer: null, timer: undefined };
    observation = current;
    setState({ status: "mounting" });
    let result: unknown;
    try {
      result = validatedObserve.call(receiver, contextFor(current));
    } catch (error) {
      raise("observe", error);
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
      (observer) => settle(current, observer),
      (error: unknown) => {
        raise("observe", error);
        fail(current, "mount-failed");
      },
    );
  };

  observe();

  return {
    field: registered,
    get state() {
      return state;
    },
    get values() {
      return values;
    },
    value(thread) {
      return values.get(threadKey(thread));
    },
    update(next) {
      if (state.status === "disposed") return;
      threads = Object.freeze(next.map(createThreadRef));
      listed = new Set(threads.map(threadKey));
      const current = observation;
      if (current === null || !current.live) return;
      const kept = new Map([...values].filter(([key]) => listed.has(key)));
      if (kept.size !== values.size) {
        values = kept;
        publish();
      }
      if (state.status === "mounting") {
        pendingUpdate = true;
        return;
      }
      deliverUpdate(current);
    },
    suspend(reason) {
      if (state.status === "disposed") return;
      teardown();
      setState({ status: "unavailable", reason });
    },
    resume() {
      if (state.status === "unavailable") observe();
    },
    retry() {
      if (state.status === "failed") observe();
    },
    dispose() {
      if (state.status === "disposed") return;
      teardown();
      setState({ status: "disposed" });
    },
  };
}

/**
 * Groups rows by a hosted field. Returns null, so the sidebar keeps its stock grouping, while the
 * field is not mounted or does not offer grouping.
 */
export function groupHostedField(hosted: HostedField, threads: readonly ThreadRef[], options: FieldGroupOptions = {}): readonly FieldGroup[] | null {
  if (hosted.state.status !== "mounted" || !hosted.field.capabilities.includes("group")) return null;
  return groupThreadsByField(hosted.field, threads, (thread) => hosted.value(thread), options);
}

/**
 * Filters rows by a hosted field. Returns every row while the field is not mounted, does not
 * offer filtering or the filter does not fit it, so a broken field never hides a stock row.
 */
export function filterHostedField(hosted: HostedField, threads: readonly ThreadRef[], filter: FieldFilter): readonly ThreadRef[] {
  if (hosted.state.status !== "mounted" || !hosted.field.capabilities.includes("filter") || !isValidFieldFilter(hosted.field, filter)) return threads;
  return threads.filter((thread) => matchesFieldFilter(hosted.field, hosted.value(thread), filter));
}
