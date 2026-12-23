// Reading and writing a dot-path field of a JSON object. Security: the path can come from a remote device, so
// `__proto__`/`constructor`/`prototype` segments are refused (prototype pollution). Use for every settings walk.

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

function splitPath(field: string): string[] {
  const keys = field.split('.');
  if (keys.length === 0) throw new Error('empty field path');
  for (const k of keys) {
    if (k === '' || FORBIDDEN.has(k)) throw new Error(`unsafe field segment: ${JSON.stringify(k)}`);
  }
  return keys;
}

/** Includes arrays (`permissions.allow`), which a walk must not replace. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Read a dot-path, or undefined. Security: OWN properties only. */
export function getJsonPath(root: unknown, field: string): unknown {
  let cursor: unknown = root;
  for (const key of splitPath(field)) {
    if (!isObject(cursor)) return undefined;
    cursor = Object.prototype.hasOwnProperty.call(cursor, key) ? (cursor as Record<string, unknown>)[key] : undefined;
  }
  return cursor;
}

/** Set a dot-path, mutating `root`; null/undefined deletes the leaf. Throws on an unsafe segment
 *  BEFORE writing. */
export function setJsonPath(root: Record<string, unknown>, field: string, value: unknown): Record<string, unknown> {
  const keys = splitPath(field);
  let cursor: Record<string, unknown> = root;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i];
    // Own properties only, as in getJsonPath: never walk into something inherited.
    const next = Object.prototype.hasOwnProperty.call(cursor, k) ? cursor[k] : undefined;
    if (!isObject(next)) cursor[k] = {};
    cursor = cursor[k] as Record<string, unknown>;
  }
  const leaf = keys[keys.length - 1];
  if (value === null || value === undefined) delete cursor[leaf];
  else cursor[leaf] = value;
  return root;
}
