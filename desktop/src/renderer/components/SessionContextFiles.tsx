import { useEffect, useState } from 'react';
import { Button, ErrorState, SettingRow } from './ui';
import type { SessionContextFile } from '../../shared/types';
import type { SkippedImport, SkippedImportReason } from '../../shared/project-instruction-summary';

// The pop-up's rows for the every-project file and for what `.claude` folders hold (card #255).

type Disk = { state: 'checking' } | { state: 'none' } | { state: 'present' } | { state: 'error'; detail?: string };

export const folderOf = (p: string) => p.replace(/[\\/][^\\/]*$/, '');

/** The every-project file when the chat started without its text: offer to add it, say a later one
 *  reaches new chats only, or say it cannot be read. Asks the disk, because the chat's record is from
 *  the moment it started. */
export function EveryProjectFile({ path, unreadable, canCreate, check, onAdd, openFile }: {
  path: string;
  unreadable?: boolean;
  /** False where context files cannot be saved (a browser paired to the computer). */
  canCreate: boolean;
  /** Bumped when the editor closes, to look again. */
  check: number;
  onAdd: () => void;
  openFile: (p: string) => void | Promise<void>;
}) {
  const [disk, setDisk] = useState<Disk>({ state: 'checking' });
  const [retry, setRetry] = useState(0);
  const look = canCreate || !!unreadable;

  useEffect(() => {
    if (!look) return;
    let live = true;
    void (async () => {
      try {
        const res = await window.claude?.project?.readContextFile?.(folderOf(path), path);
        if (!live) return;
        setDisk(res?.ok ? { state: res.content?.trim() ? 'present' : 'none' } : { state: 'error', detail: res?.error });
      } catch (e) {
        if (live) setDisk({ state: 'error', detail: e instanceof Error ? e.message : undefined });
      }
    })();
    return () => { live = false; };
  }, [look, path, check, retry]);

  if (look && disk.state === 'error') {
    return (
      <ErrorState
        variant="inline"
        message={unreadable
          ? 'Couldn’t read your instructions file (CLAUDE.md), so this chat started without it.'
          : 'Couldn’t read your instructions file (CLAUDE.md).'}
        details={disk.detail}
        onRetry={() => { setDisk({ state: 'checking' }); setRetry((n) => n + 1); }}
      />
    );
  }
  if (look && disk.state === 'present') {
    return (
      <SettingRow
        variant="item"
        title="CLAUDE.md"
        description={`${unreadable ? 'Couldn’t be read when this chat started' : 'Added after this chat started'} · new chats will read it`}
        accessory={<Button variant="secondary" size="sm" onClick={() => { void openFile(path); }}>Open</Button>}
      />
    );
  }
  return (
    <SettingRow
      variant="item"
      title="No every-project rules"
      accessory={canCreate && disk.state === 'none'
        ? <Button variant="secondary" size="sm" onClick={onAdd}>Add your instructions</Button>
        : undefined}
    />
  );
}

/** One row per command, rules-folder file or helper. */
export function FileRow({ file, title, description, openFile }: {
  file: SessionContextFile;
  title: string;
  description?: string;
  openFile: (p: string) => void | Promise<void>;
}) {
  return (
    <SettingRow
      variant="item"
      title={title}
      // A helper's description can run to a paragraph. Clamped on the text, so the row keeps its own styling.
      description={description && <span className="line-clamp-2">{description}</span>}
      accessory={<Button variant="secondary" size="sm" onClick={() => { void openFile(file.path); }}>Open</Button>}
    />
  );
}

export const ruleWhen = (f: SessionContextFile) =>
  (f.when ? `Read when it works on files matching ${f.when}` : 'Read before every chat');

const WHY_SKIPPED: Record<SkippedImportReason, string> = {
  outside: 'it is outside this project’s folder',
  private: 'it can hold passwords or keys',
  missing: 'there is no such file',
  'too-deep': 'it is more than four imports deep',
  'too-big': 'the file is too large',
  'not-text': 'it is not a text file',
  limit: 'too many imports',
  unreadable: 'it couldn’t be read',
};

/** The `@` lines a file asked for and did not get, one row each, under that file. */
export function SkippedImports({ skipped }: { skipped?: SkippedImport[] }) {
  return (
    <>
      {skipped?.map((s) => (
        <SettingRow key={s.path} variant="item" title={s.path.split(/[\\/]/).pop()} description={`Not imported: ${WHY_SKIPPED[s.reason]}`} />
      ))}
    </>
  );
}
