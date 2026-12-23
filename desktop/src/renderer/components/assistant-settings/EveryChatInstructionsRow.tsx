import { useState } from 'react';
import { ContextEditorOverlay } from '../project-view/ContextEditorOverlay';
import { newEveryProjectInstructions } from '../project-view/ProjectView';
import { getCapabilities, isRemoteMode } from '../../platform';
import type { ContextFile, ContextGroup } from '../../../shared/project-context-types';
import { ErrorState, SettingRow } from '../ui';
import { plainMessage } from '../../utils/ipc-error';

/** The every-chat CLAUDE.md, opened in the same editor a project screen uses. */
export default function EveryChatInstructionsRow() {
  const [editor, setEditor] = useState<{ project: { path: string }; file: ContextFile; fresh: boolean } | null>(null);
  const [failed, setFailed] = useState<{ message: string; details?: string } | null>(null);

  if (!getCapabilities().projectWrites) return null;

  const open = async () => {
    setFailed(null);
    try {
      // Any saved folder lists the every-chat file; the first is Home.
      const folder = (await window.claude.folders.list()).find((f) => f.exists !== false)?.path;
      if (!folder) throw new Error('no project folder is saved');
      const res = await window.claude.project.listContext(folder) as { ok?: boolean; groups?: ContextGroup[]; error?: string };
      if (!res?.ok) throw new Error(res?.error ?? 'the list was refused');
      const group = res.groups?.find((g) => g.scope === 'global');
      // createPath means the every-chat file does not exist: another file listed here (GEMINI.md) is not it.
      const file = group?.createPath ? undefined : group?.files.find((f) => f.kind === 'claude-md');
      if (file) setEditor({ project: { path: folder }, file, fresh: false });
      // Bringing the file into being is done on the computer (main refuses a paired screen).
      else if (group?.createPath && !isRemoteMode()) setEditor({ project: { path: folder }, file: newEveryProjectInstructions(group.createPath), fresh: true });
      else if (group?.createPath) setFailed({ message: 'There are no instructions yet. Add them on your computer first.' });
      else throw new Error('the instructions file was not listed');
    } catch (e) {
      setFailed({ message: 'Couldn’t open your instructions.', details: plainMessage(e, '') || undefined });
    }
  };

  return (
    <>
      <SettingRow
        variant="item"
        title="Instructions for every chat"
        description="What the assistant always reads, in every project"
        onClick={() => void open()}
      />
      {failed && <ErrorState variant="inline" message={failed.message} details={failed.details} onRetry={() => void open()} />}
      {editor && (
        <ContextEditorOverlay
          project={editor.project}
          file={editor.file}
          startEditing={editor.fresh}
          onClose={() => setEditor(null)}
        />
      )}
    </>
  );
}
