import type { ArtifactContentInfo } from './ActiveArtifactView';

export interface ArtifactViewProps {
  /** BinaryFallback needs sizeBytes to say whether the FORMAT or the SIZE is the reason. */
  contentInfo?: ArtifactContentInfo | null;
  /** A text extension (.md, .ts, .html) whose bytes sniffed binary: the format is supported,
   *  so do not claim otherwise. */
  sniffedBinaryTextFile?: boolean;
  path: string;
  /** The artifact's id — for photo-only screen marks inside a viewer. */
  artifactId?: string;
  content: string | null;
  absolutePath: string;
  isEditable: boolean;
  onEdit?: (newContent: string) => void;
  /** Save the file with one markdown task-list item ticked/unticked (the viewer's checkboxes). Only passed when the file can be saved. */
  onToggleTask?: (nextContent: string) => void;
  // Controlled edit props, owned by ActiveArtifactView; non-editing viewers ignore them.
  editing?: boolean;
  draft?: string;
  onDraftChange?: (draft: string) => void;
  onStartEdit?: () => void;
  onSaveEdit?: () => void;
  onCancelEdit?: () => void;
  // The host draws Edit / Save / Cancel; the viewer renders content only.
  hideControls?: boolean;
  /** The host's Ctrl+F bar occupies the top-right corner: move floating controls out of it. */
  findBarOpen?: boolean;
  // Reading mode (highlights, full width) vs Comments mode (margin rail). ActiveArtifactView
  // owns it; only MarkdownView reads it.
  commentsMode?: 'reading' | 'comments';
  /** The hover card's "Open in comments": switch mode and focus the thread. */
  onOpenComments?: (commentId?: string) => void;
  /** The thread to focus, set once per click and read once by CommentsMargin. */
  focusThreadId?: string;
  /** Which project's `.youcoded/comments/` sidecar the docComments IPC uses. */
  projectRoot?: string;
}
