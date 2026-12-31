// Internal helpers. The package entry does not export them.

/**
 * Sets an own enumerable property, so a key such as `__proto__` stays a key instead of
 * replacing the record's prototype.
 */
export function setOwn<Value>(target: Record<string, Value>, key: string, value: Value): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Returns a promise for a thenable result and null for anything else. It never throws: a `then`
 * getter that throws, or a `then` call that throws, becomes a rejected promise.
 */
export function promiseOf(value: unknown): Promise<unknown> | null {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return null;
  let then: unknown;
  try {
    then = (value as { then?: unknown }).then;
  } catch (error) {
    return Promise.reject(error);
  }
  if (typeof then !== "function") return null;
  try {
    return Promise.resolve(value);
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * The length of a string in Unicode code points, as JSON Schema's `minLength` and `maxLength`
 * count it. A surrogate pair counts once, and a lone surrogate counts once.
 */
export function codePointLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/**
 * Lets a plugin's `listener` hear a host's changes until it stops listening or `lifetime` ends.
 * What the host or the listener throws goes to `raise`, never to its caller.
 */
export function listenWhile<Args extends readonly unknown[]>(
  lifetime: AbortSignal,
  subscribe: (listener: (...args: Args) => void) => unknown,
  listener: unknown,
  raise: (phase: "host" | "update", error: unknown) => void,
): () => void {
  if (lifetime.aborted || typeof listener !== "function") return () => {};
  let unsubscribe: unknown;
  try {
    unsubscribe = subscribe((...args) => {
      if (lifetime.aborted) return;
      try {
        listener(...args);
      } catch (error) {
        raise("update", error);
      }
    });
  } catch (error) {
    raise("host", error);
    return () => {};
  }
  const cleanup = () => {
    const stop = unsubscribe;
    unsubscribe = undefined;
    if (typeof stop !== "function") return;
    try {
      stop();
    } catch (error) {
      raise("host", error);
    }
  };
  lifetime.addEventListener("abort", cleanup, { once: true });
  return cleanup;
}
