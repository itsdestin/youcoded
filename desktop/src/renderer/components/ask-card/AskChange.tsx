import { useEffect, useMemo, useState } from 'react';
import type { StructuredPatchHunk } from '../../../shared/types';
import { asString } from '../../utils/tool-input';
import { documentOutline } from '../../utils/document-outline';
import type { ToolCallState } from '../../../shared/types';
import { UnifiedDiff } from '../diff/UnifiedDiff';
import { countChanges, placeEdits, type EditPair } from './place-edit';

type Hljs = typeof import('highlight.js/lib/common').default;
let colours: Hljs | null = null;

/** The file's language colours, loaded when the first change is shown. Until then the text is plain. */
function useLineColours(name: string): ((text: string) => React.ReactNode) | undefined {
  const [hljs, setHljs] = useState(() => colours);
  useEffect(() => {
    if (hljs) return;
    let live = true;
    void import('highlight.js/lib/common').then((m) => { colours = m.default; if (live) setHljs(() => m.default); }, () => { /* benign: the text stays uncoloured */ });
    return () => { live = false; };
  }, [hljs]);
  const language = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  return useMemo(() => {
    if (!hljs || !language || !hljs.getLanguage(language)) return undefined;
    // Line by line, so a very long line stays plain; hljs escapes the text it wraps.
    return (text: string) => (text.length > 500 ? text
      : <code className="hljs shell-text" dangerouslySetInnerHTML={{ __html: hljs.highlight(text, { language }).value }} />);
  }, [hljs, language]);
}

/** Reads the file to number the lines. `undefined` = still reading, null = the place is not certain. */
function usePlace(path: string, pairs: EditPair[], wanted: boolean, cwd?: string): StructuredPatchHunk[] | null | undefined {
  const canRead = wanted && !!cwd && !!path;
  const [place, setPlace] = useState<StructuredPatchHunk[] | null | undefined>(undefined);
  useEffect(() => {
    if (!canRead) return;
    let live = true;
    const read = async () => {
      const found = await window.claude.artifacts.resolvePath(cwd!, path);
      if (!found.ok) return null;
      const file = await window.claude.artifacts.get(cwd!, found.artifact.id);
      return 'content' in file && typeof file.content === 'string' ? placeEdits(file.content, pairs) : null;
    };
    read().then((p) => { if (live) setPlace(p); }, () => { if (live) setPlace(null); });
    return () => { live = false; };
  }, [canRead, cwd, path, pairs]);
  return canRead ? place : null;
}

/** Inside the chat's project, the part below it; anywhere else, or with a `..` in it, the whole path. */
function shortFolder(folder: string, cwd?: string): string {
  const root = (cwd ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!root || folder.split('/').includes('..')) return folder;
  return folder === root ? '' : folder.startsWith(`${root}/`) ? folder.slice(root.length + 1) : folder;
}

/** The whole of what a file edit would do: every changed line, scrolling inside the box. */
export function AskChange({ tool, cwd }: { tool: ToolCallState; cwd?: string }) {
  const { input } = tool;
  const path = asString(input.file_path);
  const parts = path.replace(/\\/g, '/').split('/');
  const name = parts.pop() || path;
  const folder = shortFolder(parts.join('/'), cwd);
  const document = tool.toolName === 'MakeDocument' ? documentOutline(input) : '';
  const edit = tool.toolName === 'Edit' || tool.toolName === 'MultiEdit';
  const pairs = useMemo<EditPair[]>(() => {
    if (!edit) return [{ old: '', new: document || asString(input.content) }];
    const several = Array.isArray(input.edits) ? input.edits as Array<{ old_string?: unknown; new_string?: unknown } | null> : [];
    return [...(asString(input.old_string) || asString(input.new_string) ? [{ old: asString(input.old_string), new: asString(input.new_string) }] : []),
      ...several.map((c) => ({ old: asString(c?.old_string), new: asString(c?.new_string) }))];
  }, [edit, document, input]);
  // "Every place" has no one place to show.
  const place = usePlace(path, pairs, edit && input.replace_all !== true, cwd);
  const counts = useMemo(() => (document ? null : countChanges(pairs)), [pairs, document]);
  const drawText = useLineColours(document ? '' : name);
  const empty = pairs.every((p) => !p.old && !p.new);
  return (
    <div className="ask-well" data-file-path={path || undefined}>
      <div className="flex flex-wrap items-baseline gap-x-2 px-3 pt-2 pb-1 text-xs">
        <span className="font-semibold text-fg break-all">{name}</span>
        <span className="min-w-0 flex-1 text-fg-muted break-all">{folder}</span>
        {counts && !empty && <span className="tabular-nums text-fg-muted"><span className="sr-only">{`${counts.added} lines added, ${counts.removed} removed`}</span><span aria-hidden>{[counts.added && `+${counts.added}`, counts.removed && `−${counts.removed}`].filter(Boolean).join(' ')}</span></span>}
      </div>
      <div className="ask-diff scroll-mask-y max-h-72 overflow-y-auto pb-1.5" tabIndex={0}>
        {empty ? <p className="px-3 text-xs text-fg-dim">{tool.toolName === 'Edit' ? 'No change was named.' : 'An empty file.'}</p>
          : place ? <UnifiedDiff oldStr="" newStr="" structuredPatch={place} fill bare drawText={drawText} />
          // While the file is read, two lines are held for the unchanged ones about to come.
          : <div className={place === undefined ? 'pb-10' : undefined}>{pairs.map((p, i) => <UnifiedDiff key={i} oldStr={p.old} newStr={p.new} fill bare placeUnknown={edit} drawText={drawText} />)}</div>}
      </div>
    </div>
  );
}
