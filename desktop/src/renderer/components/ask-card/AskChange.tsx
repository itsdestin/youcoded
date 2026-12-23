import { asString } from '../../utils/tool-input';
import { documentOutline } from '../../utils/document-outline';
import type { ToolCallState } from '../../../shared/types';
import { UnifiedDiff } from '../diff/UnifiedDiff';

/** The whole of what a file edit would do: every changed line, scrolling inside the box. */
export function AskChange({ tool }: { tool: ToolCallState }) {
  const { input } = tool;
  const path = asString(input.file_path);
  const parts = path.replace(/\\/g, '/').split('/');
  const name = parts.pop() || path;
  const several = Array.isArray(input.edits) ? input.edits as Array<{ old_string?: unknown; new_string?: unknown } | null> : [];
  const document = tool.toolName === 'MakeDocument' ? documentOutline(input) : '';
  const pairs = tool.toolName === 'Edit'
    ? [...(asString(input.old_string) || asString(input.new_string) ? [{ old: asString(input.old_string), new: asString(input.new_string) }] : []),
      ...several.map((c) => ({ old: asString(c?.old_string), new: asString(c?.new_string) }))]
    : [{ old: '', new: document || asString(input.content) }];
  const empty = pairs.every((p) => !p.old && !p.new);
  return (
    <div className="ask-well" data-file-path={path || undefined}>
      <div className="flex flex-wrap items-baseline gap-x-2 px-3 pt-2 pb-1 text-xs">
        <span className="font-semibold text-fg break-all">{name}</span>
        <span className="text-fg-muted break-all">{parts.join('/')}</span>
      </div>
      <div className="ask-diff scroll-mask-y max-h-72 overflow-y-auto pb-1.5" tabIndex={0}>
        {empty ? <p className="px-3 text-xs text-fg-dim">{tool.toolName === 'Edit' ? 'No change was named.' : 'An empty file.'}</p>
          : pairs.map((p, i) => <UnifiedDiff key={i} oldStr={p.old} newStr={p.new} fill />)}
      </div>
    </div>
  );
}
