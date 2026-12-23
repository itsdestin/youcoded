// Read-with-fallback for the per-session status push: an empty read (statusline.sh rewriting the
// file) reuses the last value, so the status bar never blinks blank.
export interface LastKnownOptions<R, T> {
  /** Turns a raw read into the stored value; return undefined when it is unusable. Unusable
   *  values are skipped WITHOUT falling back (a garbled context file is not "missing"). */
  parse?: (raw: R) => T | undefined;
  /** Whether the read produced anything. Default: truthy. The context % file passes
   *  `raw != null` because an empty string is still "a read happened". */
  present?: (raw: R) => boolean;
}

export function mergeWithLastKnown<R, T>(
  entries: ReadonlyArray<{ desktopId: string; raw: R }>,
  last: Record<string, T>,
  opts: LastKnownOptions<R, T> = {},
): Record<string, T> {
  const present = opts.present ?? ((raw: R) => !!raw);
  const parse = opts.parse ?? ((raw: R) => raw as unknown as T);
  const out: Record<string, T> = {};
  for (const { desktopId, raw } of entries) {
    if (present(raw)) {
      const value = parse(raw);
      if (value !== undefined) {
        out[desktopId] = value;
        last[desktopId] = value;
      }
    } else if (desktopId in last) {
      out[desktopId] = last[desktopId];
    }
  }
  return out;
}
