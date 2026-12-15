// Internal helpers for records built from untrusted keys. The package entry does not export them.

/**
 * Sets an own enumerable property, so a key such as `__proto__` stays a key instead of
 * replacing the record's prototype.
 */
export function setOwn(target: Record<string, string>, key: string, value: string): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}
