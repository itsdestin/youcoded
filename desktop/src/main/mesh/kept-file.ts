// A small JSON file with a second copy beside it (`<file>.good`), so one damaged file does not lose the person's choice.
import { readFileIfExists, writeFileDurable } from './fs-durable';

const spare = (file: string): string => `${file}.good`;

export async function saveKept(file: string, value: unknown): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(value));
  await writeFileDurable(file, bytes);
  await writeFileDurable(spare(file), bytes);
}

/** The value of the file, or of its spare. null = never written; 'damaged' = written and neither copy reads. `read` answers undefined for a wrong shape. */
export async function loadKept<T>(file: string, read: (v: unknown) => T | undefined): Promise<{ value: T } | 'damaged' | null> {
  let found = false;
  for (const f of [file, spare(file)]) {
    try {
      const raw = await readFileIfExists(f);
      if (!raw) continue;
      found = true;
      const value = read(JSON.parse(raw.toString('utf8')));
      if (value === undefined) continue;
      if (f === file) await writeFileDurable(spare(file), raw).catch(() => undefined); // benign: the spare is made at the next save
      return { value };
    } catch { found = true; /* benign: the other copy is tried, and the caller hears 'damaged' when neither reads */ }
  }
  return found ? 'damaged' : null;
}
