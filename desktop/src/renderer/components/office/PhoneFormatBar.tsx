// The phone's formatting controls: one bar above the keyboard, and the Aa panel in the keyboard's place.
import React, { useEffect, useRef, useState } from 'react';
import { Button, SegmentedTabs, Select } from '../ui';
import { CommandGlyph } from './office-icons';
import type { OfficeCommand, OfficeCommandState, OfficeFormat } from './EditorFrame';

type Send = (op: string, value?: unknown) => void;
interface Props {
  state: OfficeCommandState;
  /** Null until the editor reports its text formatting (documents on a phone only). */
  format: OfficeFormat | null;
  groups: { cmd: OfficeCommand; label: string }[][];
  command: (cmd: OfficeCommand) => void;
  send: Send;
  /** Puts the caret back in the document, which brings the keyboard up again. */
  focusEditor: () => void;
}

const HIGHLIGHTS: [string, string][] = [['Yellow', '#ffff00'], ['Green', '#00ff00'], ['Light blue', '#00ffff'], ['Pink', '#ff00ff'], ['Red', '#ff0000'], ['Light gray', '#c0c0c0']];
const COLORS: [string, string][] = [['Black', '#000000'], ['Gray', '#6b6b6b'], ['Red', '#d33a3a'], ['Orange', '#e08a1e'], ['Green', '#2e8b57'], ['Blue', '#2f6fd6'], ['Purple', '#8a4bd0']];
const FONTS = ['Arial', 'Calibri', 'Cambria', 'Courier New', 'Times New Roman'];
const STYLES = ['Normal', 'Title', 'Heading 1', 'Heading 2'];
const SPACINGS = ['1', '1.15', '1.5', '2', '2.5', '3'];
const PANEL_MIN = 300;

const keyboardNow = () => Number.parseFloat(document.documentElement.style.getPropertyValue('--kb-offset')) || 0;

function Glyph({ d }: { d: string }) {
  return <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={d} /></svg>;
}
const HIGHLIGHT = 'M9 11l-5 5v3h5l3-3M9 11l7-7 5 5-7 7z';
const JUSTIFY = 'M4 6h16M4 10h16M4 14h16M4 18h16';
const OUTDENT = 'M10 6h10M10 12h10M10 18h10M7 9l-3 3 3 3';
const INDENT = 'M10 6h10M10 12h10M10 18h10M4 9l3 3-3 3';
const TOGGLE = 'w-8 h-8 shrink-0 text-fg aria-pressed:!bg-accent aria-pressed:!text-on-accent';
const TROUGH = 'flex-1 min-w-0 flex items-center justify-around h-9 rounded-control-group bg-inset border border-edge-dim';

function Swatch({ name, color, on, onPick }: { name: string; color: string | null; on?: boolean; onPick: () => void }) {
  return (
    <button type="button" aria-label={name} aria-pressed={!!on} onClick={onPick}
      className={`coarse-hit w-7 h-7 shrink-0 rounded-full border border-edge-strong ${on ? 'ring-2 ring-accent ring-offset-2 ring-offset-panel' : ''}`}
      style={{ background: color ?? 'linear-gradient(135deg, #fff 46%, #d33 46% 54%, #fff 54%)' }} />
  );
}

export function PhoneFormatBar({ state, format, groups, command, send, focusEditor }: Props) {
  const [panel, setPanel] = useState(false);
  const [picking, setPicking] = useState<null | 'highlight' | 'color'>(null);
  const [lastHighlight, setLastHighlight] = useState(HIGHLIGHTS[0][1]);
  const [height, setHeight] = useState(PANEL_MIN);
  const wentDown = useRef(false);

  // The keyboard coming back (the person tapped the page) takes the panel's place.
  useEffect(() => {
    if (!panel) return undefined;
    const check = () => {
      const k = keyboardNow();
      if (k < 40) wentDown.current = true;
      else if (wentDown.current && k > 120) setPanel(false);
    };
    check();
    const mo = new MutationObserver(check);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    return () => mo.disconnect();
  }, [panel]);

  const togglePanel = () => {
    setPicking(null);
    if (panel) { setPanel(false); focusEditor(); return; }
    const k = keyboardNow();
    setHeight(Math.max(PANEL_MIN, k));
    wentDown.current = k < 40;
    setPanel(true);
    (document.activeElement as HTMLElement | null)?.blur();
  };

  const cmd = (c: OfficeCommand, label: string) => (
    <Button key={c} variant="toggle" size="icon" className={TOGGLE} aria-label={label} aria-pressed={!!state[c]?.on}
      disabled={state[c] ? !state[c]!.enabled : false} onClick={() => command(c)}><CommandGlyph cmd={c} /></Button>
  );
  const act = (label: string, on: boolean | undefined, run: () => void, face: React.ReactNode) => (
    <Button key={label} variant="toggle" size="icon" className={TOGGLE} aria-label={label} aria-pressed={on} onClick={run}>{face}</Button>
  );
  const pick = (kind: 'highlight' | 'color', color: string | null) => {
    send(kind, color);
    if (kind === 'highlight' && color) setLastHighlight(color);
    setPicking(null);
  };
  const swatches = (kind: 'highlight' | 'color') => (
    <>
      {kind === 'highlight' && <Swatch name="No highlight" color={null} onPick={() => pick(kind, null)} />}
      {(kind === 'highlight' ? HIGHLIGHTS : COLORS).map(([name, c]) => (
        <Swatch key={c} name={name} color={c} on={kind === 'color' && format?.color === c} onPick={() => pick(kind, c)} />
      ))}
    </>
  );
  const size = format?.size;
  const step = (by: number) => { if (size) send('size', Math.max(1, Math.min(300, Math.round(size) + by))); };
  const inkBar = (color: string) => <span className="block w-[18px] h-1 rounded-full" style={{ background: color }} />;

  return (
    // Buttons must not take focus from the document: that would drop the keyboard and the selection.
    <div onMouseDown={(e) => e.preventDefault()}>
      <div className="px-2.5 pb-2.5">
        <div role="toolbar" aria-label="Formatting" className="h-[46px] px-2.5 rounded-full border border-edge-card flex items-center gap-0.5 select-none overflow-hidden"
          style={{ background: 'color-mix(in srgb, var(--panel) 82%, transparent)' }}>
          {!format ? (
            <div className="flex-1 min-w-0 flex items-center justify-around">
              {groups.flat().map(({ cmd: c, label }) => cmd(c, label))}
            </div>
          ) : picking ? (
            <div className="flex-1 min-w-0 flex items-center justify-between pr-1">
              <Button variant="ghost" size="icon" className="text-fg" aria-label="Back to formatting" onClick={() => setPicking(null)}><Glyph d="M15 19l-7-7 7-7" /></Button>
              {picking === 'highlight' && !format.selected
                ? <span className="flex-1 text-xs text-fg px-1">Select some text to highlight it.</span>
                : swatches(picking)}
            </div>
          ) : (
            <div className="flex-1 min-w-0 flex items-center justify-between">
              <div className="flex items-center h-8 rounded-control-group bg-inset border border-edge-dim text-fg">
                <Button variant="ghost" size="icon" className="w-7 text-fg" aria-label="Smaller text" disabled={!size} onClick={() => step(-1)}>−</Button>
                <span className="min-w-5 text-center text-sm" aria-label="Text size">{size ? Math.round(size * 10) / 10 : '–'}</span>
                <Button variant="ghost" size="icon" className="w-7 text-fg" aria-label="Larger text" disabled={!size} onClick={() => step(1)}>+</Button>
              </div>
              {cmd('bold', 'Bold')}{cmd('italic', 'Italic')}{cmd('underline', 'Underline')}
              {act('Highlight', undefined, () => setPicking('highlight'), <span className="grid justify-items-center gap-0.5"><Glyph d={HIGHLIGHT} />{inkBar(lastHighlight)}</span>)}
              {act('Text color', undefined, () => setPicking('color'), <span className="grid justify-items-center gap-0.5"><b className="leading-4 text-sm">A</b>{inkBar(format.color ?? '#000000')}</span>)}
              {cmd('markers', 'Bulleted list')}
              <Button variant="toggle" size="icon" className={`${TOGGLE} w-10 text-sm font-semibold`} aria-label="More formatting" aria-pressed={panel} aria-expanded={panel} onClick={togglePanel}>Aa</Button>
            </div>
          )}
        </div>
      </div>
      {panel && format && (
        // Shrinks by whatever keyboard is still up, so swapping the two never moves the page.
        <div className="overflow-hidden bg-panel border-t border-edge-dim" style={{ height: `calc(${height}px - var(--kb-offset, 0px))` }}>
          <div className="flex flex-col justify-between gap-2 px-3.5 pt-3 overflow-y-auto" style={{ height, paddingBottom: 'calc(1rem + env(safe-area-inset-bottom))' }}>
            <SegmentedTabs variant="contained" aria-label="Text style" value={format.style ?? ''} onChange={(s) => send('style', s)}
              tabs={STYLES.map((s) => ({ id: s, label: s }))} />
            <div className="flex items-center gap-2">
              <Select className="flex-1 min-w-0" aria-label="Font" value={format.font ?? ''} placeholder="Font" onChange={(f) => send('font', f)}
                options={[...new Set([...(format.font ? [format.font] : []), ...FONTS])].map((f) => ({ value: f, label: f }))} />
              <div className={TROUGH}>
                {act('Strikethrough', !!format.strike, () => send('strike', !format.strike), <s className="text-sm">S</s>)}
                {act('Superscript', format.baseline === 1, () => send('baseline', format.baseline === 1 ? 0 : 1), <span className="text-sm">x<sup className="text-3xs">2</sup></span>)}
                {act('Subscript', format.baseline === 2, () => send('baseline', format.baseline === 2 ? 0 : 2), <span className="text-sm">x<sub className="text-3xs">2</sub></span>)}
              </div>
            </div>
            <div className="flex items-center justify-between"><span className="text-xs text-fg w-16 shrink-0">Highlight</span>{swatches('highlight')}</div>
            <div className="flex items-center justify-between"><span className="text-xs text-fg w-16 shrink-0">Text color</span>{swatches('color')}</div>
            <div className="flex items-center gap-2">
              <div className={TROUGH}>
                {cmd('align-left', 'Align left')}{cmd('align-center', 'Center')}{cmd('align-right', 'Align right')}
                {act('Justify', format.align === 3, () => send('align', 3), <Glyph d={JUSTIFY} />)}
              </div>
              <div className={TROUGH}>
                {cmd('markers', 'Bulleted list')}{cmd('numbering', 'Numbered list')}
                {act('Decrease indent', undefined, () => send('outdent'), <Glyph d={OUTDENT} />)}
                {act('Increase indent', undefined, () => send('indent'), <Glyph d={INDENT} />)}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Select className="flex-1 min-w-0" aria-label="Line spacing" value={format.spacing ? String(format.spacing) : ''} placeholder="Line spacing" onChange={(v) => send('spacing', Number(v))}
                options={[...new Set([...(format.spacing ? [String(format.spacing)] : []), ...SPACINGS])].map((s) => ({ value: s, label: `Line spacing ${s}` }))} />
              <Button variant="secondary" className="flex-1 min-w-0 h-9" onClick={() => send('clear')}>Clear formatting</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
