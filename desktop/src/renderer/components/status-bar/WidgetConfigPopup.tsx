// The "Status bar widgets" popup.
import { useState } from 'react';
import { useEscClose } from '../../hooks/use-esc-close';
import { createPortal } from 'react-dom';
import { useTheme } from '../../state/theme-context';
import { type WidgetId, type RelevanceContext, widgetUnavailableReason } from '../../state/status-widgets';
import { CARD_LEVEL_1, CARD_LEVEL_2, CheckboxMark, Dialog, FoldRow, SectionLabel, SettingRow, Toggle, Tooltip } from '../ui';
import { useScreenOpen, ScreenMark } from '../../shoot-mode';
import { WIDGET_CATEGORIES } from './widget-catalog';

/** A widget's hint: the first sentence of its description. */
const firstSentence = (text: string) => { const m = text.match(/^.*?[.!?](\s|$)/); return (m ? m[0] : text).trim(); };

// --- Config Popup ---
// Centered modal (matches SettingsPanel popup style) for customizing status bar widgets

export function WidgetConfigPopup({ open, onClose, visible, toggle, relevance }: {
  open: boolean;
  onClose: () => void;
  visible: Set<WidgetId>;
  toggle: (id: WidgetId) => void;
  /** What this session can actually show — the SAME values the bar itself
   *  gates on, so the menu can never offer a chip the bar refuses to draw. */
  relevance: RelevanceContext;
}) {
  useEscClose(open, onClose);
  // Track whether the Theme widget's cycle editor is expanded. Separate from
  // expandedInfo because the cycle editor is Theme-specific and collapses the
  // info panel when opened (and vice-versa) — they're mutually exclusive rows.
  const [cycleEditorOpen, setCycleEditorOpen] = useState(false);
  useScreenOpen('chat/status-bar/themes', () => setCycleEditorOpen(true)); // photo-only build
  // Theme list + cycle membership come from the theme context, consumed here
  // so the Theme pill's cycle can be edited without leaving the widget popup.
  const { allThemes, cycleList, setCycleList } = useTheme();
  // Scroll-fade: hide scrollbar, fade edges to signal hidden scroll room.

  if (!open) return null;

  const toggleCycle = (slug: string) => {
    if (cycleList.includes(slug)) {
      // Keep at least one theme in the cycle — otherwise the pill has nothing to rotate to.
      const next = cycleList.filter(s => s !== slug);
      if (next.length > 0) setCycleList(next);
    } else {
      setCycleList([...cycleList, slug]);
    }
  };

  return createPortal(
    <>
      {/* This popup already used the outer-flex-wrapper centering that Dialog
          now owns -- it was one of the two places that had independently
          discovered transform centering breaks a bounded scroll region. Its
          "No flex-1" workaround is gone too: that was needed because its body
          was a bare scrolling div with no min-height:0, which Dialog's body
          supplies. */}
      {/* WHY no line under the title, and an "Always on" section instead (final-fixes#PR-7d,
          Destin: "remove subheader under status bar widgets, add a new "always on" section with
          model, permission, tag/not, etc lines with on but greyed toggles that can't be
          disabled"; popup-cards-1#PC-2 kept other popups' lines but not this one). */}
      <Dialog screen="chat/status-bar" open onClose={onClose} title="Status bar widgets" size="panel">
        {/* WHY labelled cards with a hint under every name (pick-menus, 2026-10-01; Destin,
            LB-9: "rethink these kinds of checkbox menus … this still doesn't look/feel
            right"): the rows sat bare on the popup (guide: a label first, nothing bare)
            and every explanation hid behind its own (i). The hint is the description's
            first sentence; the "Best for" advice behind the (i) is dropped. Switches on
            the right, like Settings (pick-menus#PM-1). */}
        {WIDGET_CATEGORIES.map((cat) => (
          <section key={cat.name}>
            <SectionLabel className="mb-2">{cat.name}</SectionLabel>
            {/* WHY spaced rows, no divide-y (final review F17; decisions "Card levels": never a
                full-width line inside a card) — 8px between rows (decisions "Popup spacing"). */}
            <div className={`${CARD_LEVEL_1} px-3 py-2.5 space-y-2`}>
              {cat.widgets.map((w) => {
                const reason = widgetUnavailableReason(w.id, relevance);
                const on = !!w.locked || visible.has(w.id);
                const hint = reason ?? w.hint ?? firstSentence(w.description);
                const canToggle = !w.locked && !reason;
                // An always-on row shows its switch on and greyed, never a control (PR-7d).
                return (
                  <div key={w.id} data-widget-row={w.id}>
                    {/* The shared settings row (switch vertically centred beside title and
                        hint). A row that doesn't apply here is dimmed with its reason as the
                        hint and NO switch — not a control in this session; its saved choice
                        returns in a session where it applies. */}
                    <SettingRow
                      header
                      variant="item"
                      title={w.label}
                      description={hint}
                      className={reason ? 'opacity-50' : ''}
                      control={w.locked || canToggle ? <Toggle checked={on} disabled={!!w.locked} onChange={() => { if (!w.locked) toggle(w.id); }}
                        aria-label={w.locked ? `${w.label} (always on)` : w.label} /> : undefined}
                    />
                    {/* The Theme pill's cycle: which themes a tap rotates through. A fold
                        under its own row instead of a pencil beside it. */}
                    {w.id === 'theme' && !reason && (
                      <FoldRow className="mt-2" title="Theme cycle" description={`${cycleList.length} theme${cycleList.length === 1 ? '' : 's'} — tap the pill to rotate`}
                        open={cycleEditorOpen} onToggle={setCycleEditorOpen}>
                        <ScreenMark name="chat/status-bar/themes" />
                        <div className={`${CARD_LEVEL_2} p-1`}>
                          {allThemes.map(t => {
                            const inCycle = cycleList.includes(t.slug);
                            const isOnly = inCycle && cycleList.length === 1;
                            return (
                              <Tooltip key={t.slug} text={(isOnly ? 'At least one theme must stay in the cycle' : undefined) ?? ''}>
                                <button type="button" onClick={() => toggleCycle(t.slug)} disabled={isOnly}
                                  className={`flex items-center gap-2 w-full px-2 py-1 rounded-sm text-left text-2xs transition-colors ${isOnly ? 'cursor-not-allowed' : 'hover:bg-inset'}`}>
                                  {/* WHY no colour dot before the name (final-review#CH-17, Destin:
                                      "remove the weird color dots next to the themes"): the tick and
                                      the theme's name are the whole row. */}
                                  <CheckboxMark checked={inCycle} />
                                  <span className="text-fg truncate">{t.name}</span>
                                </button>
                              </Tooltip>
                            );
                          })}
                        </div>
                      </FoldRow>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </Dialog>
    </>,
    document.body
  );
}
