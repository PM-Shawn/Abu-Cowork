/** Each worker retains the credentials used by its execution for diagnostic filtering. */
export function createNodeSecretRedactor() {
  const secrets = new Set<string>();
  function text(value: string): string {
    for (const secret of [...secrets].sort((left, right) => right.length - left.length)) value = value.replaceAll(secret, '[REDACTED]');
    return value;
  }
  function sanitize(value: unknown): unknown {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(sanitize);
    if (value === null || typeof value !== 'object') return value;
    const result: Record<string, unknown> = Object.create(null);
    for (const [original, item] of Object.entries(value)) {
      const sanitized = text(original);
      let name = sanitized;
      let index = 2;
      while (Object.hasOwn(result, name)) name = `${sanitized}[${index++}]`;
      result[name] = sanitize(item);
    }
    return result;
  }
  return {
    add(values: readonly string[]): void { for (const value of values) if (value) secrets.add(value); },
    text,
    split(value: string): { visible: string; pending: string } {
      const sanitized = text(value);
      let length = 0;
      for (const secret of secrets) {
        for (let size = Math.min(secret.length - 1, sanitized.length); size > length; size--) {
          if (sanitized.endsWith(secret.slice(0, size))) { length = size; break; }
        }
      }
      return { visible: sanitized.slice(0, sanitized.length - length), pending: sanitized.slice(sanitized.length - length) };
    },
    value<T>(value: T): T {
      return sanitize(JSON.parse(JSON.stringify(value))) as T;
    },
  };
}
