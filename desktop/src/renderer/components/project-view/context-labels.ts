import type { ContextFile } from '../../../shared/project-context-types';

// Load timing spelled out in words, never a glyph. Shared by ContextTab and
// ContextEditorOverlay so the wording cannot drift.
export function timingLabel(f: ContextFile): string {
  switch (f.timing) {
    case 'always': return 'Always';
    case 'always-everywhere': return 'Always · everywhere';
    case 'conditional': return f.glob ? `When editing ${f.glob}` : 'Conditional';
    case 'on-recall': return 'When relevant';
    case 'index': return 'Index';
    default: return '';
  }
}
