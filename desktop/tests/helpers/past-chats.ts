// Shared builders for the past-chats list tests: fake Claude Code transcripts on disk under a stubbed home folder,
// and fake native-session entries. Every function takes the stubbed home so the test file owns the temp folder.
import fs from 'fs';
import path from 'path';
import { nativeStoreSlug } from '../../src/main/slug-encoding';

export const SID_A = '11111111-1111-4111-8111-111111111111';
export const SID_B = '22222222-2222-4222-8222-222222222222';

export const jsonlLine = (obj: Record<string, unknown>): string => JSON.stringify(obj) + '\n';

/** A realistic minimal transcript: meta line, user prompt, assistant reply (over 500 bytes), then optional trailing lines
 *  (tool traffic normally sits between the last assistant message and end-of-file). */
export function writeTranscript(home: string, slug: string, sid: string, opts: {
  firstUserText?: string | unknown[];
  lastTimestamp?: string;
  model?: string;
  trailing?: Record<string, unknown>[];
} = {}): string {
  const dir = path.join(home, '.claude', 'projects', slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  let content = '';
  content += jsonlLine({ type: 'user', isMeta: true, uuid: 'm1', timestamp: '2026-06-01T10:00:00Z', message: { content: 'meta noise' } });
  content += jsonlLine({
    type: 'user', uuid: 'u1', promptId: 'p1', timestamp: '2026-06-01T10:00:01Z',
    message: { content: opts.firstUserText ?? 'help me fix the spinner regex in the attention classifier please' },
  });
  content += jsonlLine({
    type: 'assistant', uuid: 'a1', timestamp: opts.lastTimestamp ?? '2026-06-01T10:05:00Z',
    message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done. '.repeat(40) }], ...(opts.model ? { model: opts.model } : {}) },
  });
  for (const line of opts.trailing ?? []) content += jsonlLine(line);
  fs.writeFileSync(file, content);
  return file;
}

/** Writes raw text as a transcript (for shapes writeTranscript cannot make: CRLF, no timestamps, tiny files). */
export function writeRaw(home: string, slug: string, sid: string, content: string): string {
  const dir = path.join(home, '.claude', 'projects', slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(file, content);
  return file;
}

/** A fake NativeSessionHost.list() entry. */
export function nativeEntry(home: string, o: { sessionId?: string; title?: string; cwd?: string } = {}) {
  const cwd = o.cwd ?? path.join(home, 'native-proj');
  return {
    v: 1 as const,
    sessionId: o.sessionId ?? 'native-sid',
    harnessId: 'assistant',
    binding: { modelId: 'stub', providerId: 'stub' } as any,
    cwd,
    createdAt: Date.parse('2026-06-01T00:00:00Z'),
    title: o.title,
    mtimeMs: Date.parse('2026-06-15T00:00:00Z'),
    sizeBytes: 4321,
    slug: nativeStoreSlug(cwd),
    provider: 'native' as const,
  };
}

/** Writes the real ~/.youcoded/sessions/<slug>/<id>.jsonl the "transcript has arrived" check looks for. */
export function writeNativeTranscript(home: string, cwd: string, sid: string): string {
  const dir = path.join(home, '.youcoded', 'sessions', nativeStoreSlug(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ v: 1, sessionId: sid, cwd }) + '\n');
  return file;
}
