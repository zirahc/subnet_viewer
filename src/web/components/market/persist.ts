/** Parser for useLocalStorage values that must be one of a fixed set of strings. */
export function oneOf<T extends string>(values: readonly T[]): (raw: unknown) => T | undefined {
  return (raw) => (values as readonly unknown[]).includes(raw) ? (raw as T) : undefined;
}
