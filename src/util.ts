/** Encode a server file path for use in a URL, keeping the slashes. */
export function encodeFilePath(path: string): string {
  const segments = path.replace(/^\/+/, '').split('/');
  for (const s of segments) {
    if (s === '..') {
      throw new Error('Paths may not contain ".." segments');
    }
  }
  return segments.map((s) => encodeURIComponent(s)).join('/');
}

/** Keys that would let a merge write into object prototypes. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Deep-merge `patch` into a copy of `base`. Plain objects merge key by key;
 * arrays and scalars in the patch replace the base value outright.
 */
export function deepMerge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(key)) {
      throw new Error(`Refusing to set unsafe key "${key}"`);
    }
    const existing = out[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      out[key] = deepMerge(existing, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Keep the tail of a list, reporting how many lines were dropped. */
export function tailLines(text: string, max: number): { lines: string[]; dropped: number } {
  const all = text.split(/\r?\n/);
  if (all.length && all[all.length - 1] === '') {
    all.pop();
  }
  const dropped = Math.max(0, all.length - max);
  return { lines: dropped ? all.slice(dropped) : all, dropped };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Replace `{key}` placeholders in a panel error message with metadata values. */
export function fillTemplate(message: string, metadata?: Record<string, unknown>): string {
  if (!metadata) {
    return message;
  }
  return message.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in metadata ? String(metadata[key]) : match,
  );
}

/** Build a timestamp string safe for use in backup names. */
export function compactTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}
