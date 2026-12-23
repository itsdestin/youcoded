// debounced-json-writer.ts — save a small JSON file after a burst of changes settles, off the main thread.
// A burst (e.g. window drag events) becomes one async atomic write; blocking writes per event can
// stall the app. flush() on quit keeps the last value.
import { atomicWrite } from './atomic-write';

export interface DebouncedJsonWriter {
  /** Note that `getValue()` has changed; it is read when the write actually happens, so the file
   *  always gets the latest state, not the state at the time of the call. */
  schedule(): void;
  /** Write now if a change is pending, and wait for any write in flight. Never rejects. */
  flush(): Promise<void>;
}

// Every writer made, so quit can flush them all with one call (runShutdown in main.ts).
const allWriters = new Set<DebouncedJsonWriter>();

/** Write every pending change now. Never rejects. */
export async function flushDebouncedJsonWrites(): Promise<void> {
  await Promise.all([...allWriters].map((w) => w.flush()));
}

export function createDebouncedJsonWriter(opts: {
  file: string;
  getValue: () => unknown;
  delayMs?: number;
  /** Defaults to compact JSON. */
  serialize?: (v: unknown) => string;
}): DebouncedJsonWriter {
  const delay = opts.delayMs ?? 500;
  const serialize = opts.serialize ?? ((v) => JSON.stringify(v));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  // Writes run one at a time so an older write can never land after a newer one.
  let inFlight: Promise<void> = Promise.resolve();

  const writeNow = (): Promise<void> => {
    timer = null;
    if (!dirty) return inFlight;
    dirty = false;
    // Serialize now so the file matches the moment we decided to write.
    const text = serialize(opts.getValue());
    inFlight = inFlight.then(() => atomicWrite(opts.file, text)).catch(() => { /* best effort, as before */ });
    return inFlight;
  };

  const writer: DebouncedJsonWriter = {
    schedule() {
      dirty = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { void writeNow(); }, delay);
      // A pending save must not keep the process alive; quit calls flush() explicitly.
      (timer as any).unref?.();
    },
    async flush() {
      if (timer) clearTimeout(timer);
      await writeNow();
      await inFlight;
    },
  };
  allWriters.add(writer);
  return writer;
}
