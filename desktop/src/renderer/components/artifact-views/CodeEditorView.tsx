// CodeEditorView — CodeMirror 6 viewer/editor for code files.
// - Data arrives only through props (nothing Node-only): the same bundle runs on Android.
// - Registers its EditorView in editor-registry so build-menu gets line numbers from
//   state.doc.lineAt(); the DOM is virtualized, so counting textContent gives wrong ones.
// - Soft keyboard: scrollMargins feeds --kb-offset, because Android overlays the keyboard
//   without resizing the viewport. Do not shrink the root container instead (it jitters).
// - A wholesale document replacement uses a fresh EditorState, so undo cannot cross it.
import { useEffect, useRef, useState } from 'react';
import { EditorView, keymap, lineNumbers, drawSelection, highlightActiveLineGutter } from '@codemirror/view';
import { EditorState, Compartment, type Extension } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { foldGutter, bracketMatching, indentOnInput, LanguageDescription } from '@codemirror/language';
import { search, searchKeymap, searchPanelOpen, closeSearchPanel } from '@codemirror/search';
import { languages } from '@codemirror/language-data';
import { useTheme } from '../../state/theme-context';
import { useEscInField } from '../../hooks/use-esc-close';
import { buildCmThemeExtensions } from './cm/cm-theme';
import { registerEditorView, unregisterEditorView } from './cm/editor-registry';
import { refLineHighlight, installCodeRefHighlight, flashPendingJump } from './cm/ref-line-highlight';
import type { ArtifactViewProps } from './types';

// Bottom scroll margin = soft-keyboard height, read on every scroll computation.
function vvpOffsetPx(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--kb-offset').trim(); // any keyboard, not only the chat's (useVisualViewport.ts)
  const n = parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function CodeEditorView({ path, content, editing = false, draft = '', onDraftChange, projectRoot }: ArtifactViewProps) {
  const { activeTheme } = useTheme();
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  // Escape closes the search panel, not the file around it. Only while focus is in the file: with the panel
  // beside the chat, Escape typed in the message box is not the search's to take.
  const [searching, setSearching] = useState(false);
  const [within, setWithin] = useState(false);
  useEscInField(searching && within, () => {
    const view = viewRef.current;
    if (view) { closeSearchPanel(view); view.focus(); }
  });
  // Stable compartments so reconfiguration never rebuilds unrelated extensions.
  const comp = useRef({ lang: new Compartment(), theme: new Compartment(), edit: new Compartment() }).current;
  // The loaded language support, cached so document replacement keeps it.
  const langRef = useRef<Extension | null>(null);
  // Refs for values the (stable) updateListener closure must see fresh.
  const editingRef = useRef(editing); editingRef.current = editing;
  const onDraftChangeRef = useRef(onDraftChange); onDraftChangeRef.current = onDraftChange;

  const editExtensions = (isEditing: boolean): Extension => [
    EditorState.readOnly.of(!isEditing),
    EditorView.editable.of(isEditing),
  ];

  const buildState = (doc: string): EditorState => EditorState.create({
    doc,
    extensions: [
      lineNumbers(),
      foldGutter(),
      highlightActiveLineGutter(),
      drawSelection(),
      history(),
      bracketMatching(),
      indentOnInput(),
      search({ top: true }),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
      comp.edit.of(editExtensions(editingRef.current)),
      comp.lang.of(langRef.current ?? []),
      comp.theme.of(buildCmThemeExtensions()),
      EditorView.scrollMargins.of(() => ({ bottom: vvpOffsetPx() })),
      // Ask-about chips from this file light up their lines (ref-line-highlight.ts).
      refLineHighlight,
      EditorView.updateListener.of((u) => {
        setSearching(searchPanelOpen(u.state));
        if (u.docChanged && editingRef.current) onDraftChangeRef.current?.(u.state.doc.toString());
      }),
    ],
  });
  const buildStateRef = useRef(buildState); buildStateRef.current = buildState;

  // One EditorView per file. Language loads async from language-data (its own
  // lazy chunk per language — served from the local asset origin, so this is
  // not a network dependency on Android).
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({ state: buildStateRef.current(''), parent: host });
    viewRef.current = view;
    registerEditorView(host, view);
    installCodeRefHighlight();
    const cancelPending = flashPendingJump(view, path);
    let dead = false;
    const base = path.split('/').pop() ?? path;
    const desc = LanguageDescription.matchFilename(languages, base);
    if (desc) {
      desc.load().then((support) => {
        if (dead) return;
        langRef.current = support;
        view.dispatch({ effects: comp.lang.reconfigure(support) });
      }).catch(() => { /* no highlighting — the editor still works */ });
    }
    return () => {
      dead = true;
      cancelPending();
      unregisterEditorView(host);
      view.destroy();
      viewRef.current = null;
      setSearching(false);
      setWithin(false);
      langRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  // Document sync. While editing, the doc drives `draft`, so this is a no-op; a wholesale
  // replacement (load, refetch, conflict resolution) swaps in a fresh state, clearing undo.
  const want = editing ? draft : (content ?? '');
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (view.state.doc.toString() !== want) {
      view.setState(buildStateRef.current(want));
      // A fresh state has no search panel, and setState tells no listener.
      setSearching(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [want]);

  // Edit-mode toggle without touching the document or history.
  useEffect(() => {
    viewRef.current?.dispatch({ effects: comp.edit.reconfigure(editExtensions(editing)) });
    // Edit means "I want to type": without focus the next keys go nowhere.
    if (editing) viewRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, path]);

  // Re-derive the syntax palette on theme change; rAF so the new CSS variables have applied.
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      viewRef.current?.dispatch({ effects: comp.theme.reconfigure(buildCmThemeExtensions()) });
    });
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTheme]);

  // The host must render unconditionally: the mount effect runs only on [path], so an early
  // return on null content would leave hostRef null and no editor would ever be created.
  return (
    <div className="relative h-full">
      <div
        ref={hostRef}
        className="h-full overflow-hidden"
        // The editor and its search panel are both inside this box.
        onFocus={() => setWithin(true)}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setWithin(false); }}
        // build-menu.ts contract: data-artifact-viewer routes right-clicks to the artifact menu;
        // source 'cm6' takes line numbers from the EditorView, never from textContent.
        data-artifact-viewer
        data-doc-path={path}
        // build-menu.ts files a new comment under the project read from THIS attribute; without
        // it a code comment lands in "no project" and nobody viewing this file sees it.
        data-project-root={projectRoot ?? ''}
        data-artifact-source="cm6"
      />
    </div>
  );
}
