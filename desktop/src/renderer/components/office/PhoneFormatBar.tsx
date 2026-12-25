// The phone's formatting controls: one bar above the keyboard, and the Aa panel in the keyboard's place.
import React, { useEffect, useRef, useState } from 'react';
import { Button, SegmentedTabs, Select } from '../ui';
import { ChevronDown } from '../ui/ChevronDown';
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
const TOGGLE = 'w-8 h-8 shrink-0';
const TROUGH = 'flex-1 min-w-0 flex items-center justify-around h-9 rounded-control-group bg-inset border border-edge-dim';

function Swatch({ name, color, on, onPick }: { name: string; color: string | null; on?: boolean; onPick: () => void }) {
  return (
    <button type="button" aria-label={name} aria-pressed={!!on} onClick={onPick}
      className={`coarse-hit w-7 h-7 shrink-0 rounded-full border border-edge-strong ${on ? 'ring-2 ring-accent ring-offset-2 ring-offset-panel' : ''}`}
      style={{ background: color ?? 'linear-gradient(135deg, #fff 46%, #d33 46% 54%, #fff 54%)' }} />
  );
}

/** True while the on-screen keyboard is up. */
function useKeyboardUp(): boolean {
  const [up, setUp] = useState(() => keyboardNow() > 120);
  useEffect(() => {
    const mo = new MutationObserver(() => setUp(keyboardNow() > 120));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    return () => mo.disconnect();
  }, []);
  return up;
}

const FILLS: [string, string][] = [['Yellow', '#fff2a8'], ['Green', '#cdeccb'], ['Blue', '#cfe3fa'], ['Pink', '#fbd3e1'], ['Orange', '#fddcb5'], ['Gray', '#e3e3e3']];
const NUMBERS: [string, number, string][] = [['Plain', 0, 'General'], ['1.00', 1, '#,##0.00'], ['$', 4, '$#,##0.00'], ['%', 8, '0.00%'], ['Date', 5, 'm/d/yyyy']];
const BUCKET = 'M5 11l7-7 7 7-7 7zM5 11h14M20 15s1.5 2 1.5 3a1.5 1.5 0 01-3 0c0-1 1.5-3 1.5-3z';
const SUM = 'M17 5H7l6 7-6 7h10';
const WRAP = 'M4 6h16M4 12h13a3 3 0 010 6h-4M15 15l-2 3 2 3M4 18h5';
const MERGE = 'M4 5h16v14H4zM8 12h3M16 12h-3M9.5 10.5L11 12l-1.500 1.5M14.5 10.500L13 12l1.5 1.5';
const GRID = 'M4 4h16v16H4zM12 4v16M4 12h16';
const NO_GRID = 'M4 4h.01M8 4h.01M12 4h.01M16 4h.01M20 4h.01M4 8h.01M4 12h.01M4 16h.01M4 20h.01M8 20h.01M12 20h.01M16 20h.01M20 20h.01M20 8h.01M20 12h.01M20 16h.01M12 8h.01M12 12h.01M12 16h.01M8 12h.01M16 12h.01';

export function PhoneFormatBar({ state, format, groups, command, send, focusEditor }: Props) {
  const [panel, setPanel] = useState(false);
  const [picking, setPicking] = useState<null | 'highlight' | 'color'>(null);
  const [lastHighlight, setLastHighlight] = useState(HIGHLIGHTS[0][1]);
  const [height, setHeight] = useState(PANEL_MIN);
  const wentDown = useRef(false);
  const keyboardUp = useKeyboardUp();
  const cell = format?.kind === 'cell';
  const slide = format?.kind === 'slide';
  const sendRef = useRef(send);
  sendRef.current = send;
  // The editor cannot tell the keyboard from this bar's own panel, and keeps only the keyboard up between cells.
  useEffect(() => { sendRef.current('keyboard', keyboardUp); }, [keyboardUp, format?.kind]);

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
    <Button key={c} variant="toggle-accent" size="icon" className={TOGGLE} aria-label={label} aria-pressed={!!state[c]?.on}
      disabled={state[c] ? !state[c]!.enabled : false} onClick={() => command(c)}><CommandGlyph cmd={c} /></Button>
  );
  const act = (label: string, on: boolean | undefined, run: () => void, face: React.ReactNode) => (
    <Button key={label} variant="toggle-accent" size="icon" className={TOGGLE} aria-label={label} aria-pressed={on} onClick={run}>{face}</Button>
  );
  const pick = (kind: 'highlight' | 'color', color: string | null) => {
    send(kind === 'highlight' && cell ? 'fill' : kind, color);
    if (kind === 'highlight' && color) setLastHighlight(color);
    setPicking(null);
  };
  const swatches = (kind: 'highlight' | 'color') => (
    <>
      {kind === 'highlight' && <Swatch name={cell ? 'No fill' : 'No highlight'} color={null} on={cell && !format?.fill} onPick={() => pick(kind, null)} />}
      {(kind === 'highlight' ? (cell ? FILLS : HIGHLIGHTS) : COLORS).map(([name, c]) => (
        <Swatch key={c} name={name} color={c} on={kind === 'color' ? format?.color === c : cell && format?.fill === c} onPick={() => pick(kind, c)} />
      ))}
    </>
  );
  const size = format?.size;
  const step = (by: number) => { if (size) send('size', Math.max(1, Math.min(300, Math.round(size) + by))); };
  const inkBar = (color: string) => <span className="block w-4.5 h-1 rounded-full" style={{ background: color }} />;

  return (
    // Buttons must not take focus from the document: that would drop the keyboard and the selection.
    <div onMouseDown={(e) => e.preventDefault()}>
      {/* Where you are in the file; the keyboard needs the room more. */}
      {!keyboardUp && !panel && cell && (format.sheets?.length ?? 0) > 1 && (
        <div role="tablist" aria-label="Sheets" className="scroll-mask-x flex items-center gap-1 px-2.5 pb-1.5 overflow-x-auto scrollbar-none">
          {format.sheets!.map((s) => (
            <Button key={s.i} role="tab" variant={s.i === format.sheet ? 'primary' : 'raised'} aria-selected={s.i === format.sheet} onClick={() => send('sheet', s.i)}
              className="shrink-0 max-w-40 h-8"><span className="truncate">{s.name}</span></Button>
          ))}
        </div>
      )}
      {!keyboardUp && !panel && slide && (
        <div className="flex items-center justify-center gap-2 px-2.5 pb-1.5 text-sm text-fg">
          <Button variant="raised" size="icon" className="w-8 h-8" aria-label="Previous slide" disabled={!format.slide} onClick={() => send('slide', (format.slide ?? 0) - 1)}><ChevronDown className="w-4 h-4 rotate-90" /></Button>
          <span className="min-w-24 text-center">Slide {(format.slide ?? 0) + 1} of {format.slides ?? 1}</span>
          <Button variant="raised" size="icon" className="w-8 h-8" aria-label="Next slide" disabled={(format.slide ?? 0) + 1 >= (format.slides ?? 1)} onClick={() => send('slide', (format.slide ?? 0) + 1)}><Glyph d="M9 5l7 7-7 7" /></Button>
          <Button variant="raised" size="icon" className="w-8 h-8 ml-2" aria-label="New slide" onClick={() => send('slide-add')}><Glyph d="M12 5v14M5 12h14" /></Button>
        </div>
      )}
      <div className="px-2.5 pb-2.5">
        <div role="toolbar" aria-label="Formatting" className="h-11.5 px-2.5 rounded-full border border-edge-card flex items-center gap-0.5 select-none overflow-hidden"
          style={{ background: 'color-mix(in srgb, var(--panel) 82%, transparent)' }}>
          {!format ? (
            <div className="flex-1 min-w-0 flex items-center justify-around">
              {groups.flat().map(({ cmd: c, label }) => cmd(c, label))}
            </div>
          ) : picking ? (
            <div className="flex-1 min-w-0 flex items-center justify-between pr-1">
              <Button variant="toggle-accent" size="icon" aria-label="Back to formatting" onClick={() => setPicking(null)}><ChevronDown className="w-4 h-4 rotate-90" /></Button>
              {picking === 'highlight' && !cell && !format.selected
                ? <span className="flex-1 text-xs text-fg px-1">Select some text to highlight it.</span>
                : swatches(picking)}
            </div>
          ) : (
            <div className="flex-1 min-w-0 flex items-center justify-between">
              <div className="flex items-center h-8 rounded-control-group bg-inset border border-edge-dim text-fg">
                <Button variant="toggle-accent" size="icon" aria-label="Smaller text" disabled={!size} onClick={() => step(-1)}>−</Button>
                <span className="min-w-5 text-center text-sm" aria-label="Text size">{size ? Math.round(size * 10) / 10 : '–'}</span>
                <Button variant="toggle-accent" size="icon" aria-label="Larger text" disabled={!size} onClick={() => step(1)}>+</Button>
              </div>
              {cmd('bold', 'Bold')}{cmd('italic', 'Italic')}{cmd('underline', 'Underline')}
              {cell ? act('Fill color', undefined, () => setPicking('highlight'), <span className="grid justify-items-center gap-0.5"><Glyph d={BUCKET} />{inkBar(format.fill ?? 'transparent')}</span>)
                : act('Highlight', undefined, () => setPicking('highlight'), <span className="grid justify-items-center gap-0.5"><Glyph d={HIGHLIGHT} />{inkBar(lastHighlight)}</span>)}
              {act('Text color', undefined, () => setPicking('color'), <span className="grid justify-items-center gap-0.5"><b className="leading-4 text-sm">A</b>{inkBar(format.color ?? '#000000')}</span>)}
              {cell ? act('Add up', undefined, () => send('sum'), <Glyph d={SUM} />) : cmd('markers', 'Bulleted list')}
              <Button variant="toggle-accent" size="icon" className={`${TOGGLE} w-10`} aria-label="More formatting" aria-pressed={panel} aria-expanded={panel} onClick={togglePanel}><b className="text-sm font-semibold">Aa</b></Button>
            </div>
          )}
        </div>
      </div>
      {panel && format && (
        // Shrinks by whatever keyboard is still up, so swapping the two never moves the page.
        <div className="overflow-hidden bg-panel border-t border-edge-dim" style={{ height: `calc(${height}px - var(--kb-offset, 0px))` }}>
          <div className="scroll-mask flex flex-col justify-between gap-2 px-3.5 pt-3 overflow-y-auto" style={{ height, paddingBottom: 'calc(1rem + env(safe-area-inset-bottom))' }}>
            {cell ? (
              <SegmentedTabs variant="contained" aria-label="Number format" value={String(format.number ?? '')} onChange={(n) => send('number', NUMBERS.find((x) => String(x[1]) === n)?.[2])}
                tabs={NUMBERS.map(([label, id]) => ({ id: String(id), label }))} />
            ) : slide ? (
              <div className="flex items-center gap-2">
                <Button variant="secondary" className="flex-1 h-9" onClick={() => send('slide-add')}>New slide</Button>
                <Button variant="secondary" className="flex-1 h-9" onClick={() => send('slide-copy')}>Duplicate</Button>
                <Button variant="secondary" className="flex-1 h-9" disabled={(format.slides ?? 1) < 2} onClick={() => send('slide-delete')}>Delete slide</Button>
              </div>
            ) : (
              <SegmentedTabs variant="contained" aria-label="Text style" value={format.style ?? ''} onChange={(s) => send('style', s)}
                tabs={STYLES.map((s) => ({ id: s, label: s }))} />
            )}
            <div className="flex items-center gap-2">
              <Select className="flex-1 min-w-0" aria-label="Font" value={format.font ?? ''} placeholder="Font" onChange={(f) => send('font', f)}
                options={[...new Set([...(format.font ? [format.font] : []), ...FONTS])].map((f) => ({ value: f, label: f }))} />
              <div className={TROUGH}>
                {act('Strikethrough', !!format.strike, () => send('strike', !format.strike), <s className="text-sm">S</s>)}
                {cell ? <>
                  {act('Wrap text', !!format.wrap, () => send('wrap', !format.wrap), <Glyph d={WRAP} />)}
                  {act('Merge cells', !!format.merged, () => send('merge', !format.merged), <Glyph d={MERGE} />)}
                </> : <>
                {act('Superscript', format.baseline === 1, () => send('baseline', format.baseline === 1 ? 0 : 1), <span className="text-sm">x<sup className="text-3xs">2</sup></span>)}
                {act('Subscript', format.baseline === 2, () => send('baseline', format.baseline === 2 ? 0 : 2), <span className="text-sm">x<sub className="text-3xs">2</sub></span>)}
                </>}
              </div>
            </div>
            <div className="flex items-center justify-between"><span className="text-xs text-fg w-16 shrink-0">{cell ? 'Fill' : 'Highlight'}</span>{swatches('highlight')}</div>
            <div className="flex items-center justify-between"><span className="text-xs text-fg w-16 shrink-0">Text color</span>{swatches('color')}</div>
            <div className="flex items-center gap-2">
              <div className={TROUGH}>
                {slide
                  ? ([['Align left', 1, 'M4 6h16M4 10h10M4 14h16M4 18h10'], ['Center', 2, 'M4 6h16M7 10h10M4 14h16M7 18h10'], ['Align right', 0, 'M4 6h16M10 10h10M4 14h16M10 18h10']] as const)
                    .map(([label, v, d]) => act(label, format.align === v, () => send('align', v), <Glyph d={d} />))
                  : <>{cmd('align-left', 'Align left')}{cmd('align-center', 'Center')}{cmd('align-right', 'Align right')}</>}
                {!cell && act('Justify', format.align === 3, () => send('align', 3), <Glyph d={JUSTIFY} />)}
              </div>
              <div className={TROUGH}>
                {cell ? <>
                  {act('All borders', undefined, () => send('borders', true), <Glyph d={GRID} />)}
                  {act('No borders', undefined, () => send('borders', false), <Glyph d={NO_GRID} />)}
                </> : <>
                {cmd('markers', 'Bulleted list')}{cmd('numbering', 'Numbered list')}
                {act('Decrease indent', undefined, () => send('outdent'), <Glyph d={OUTDENT} />)}
                {act('Increase indent', undefined, () => send('indent'), <Glyph d={INDENT} />)}
                </>}
              </div>
            </div>
            {cell ? (
              <div className="flex items-center gap-2">
                {([['+ Row', 'row-add'], ['+ Column', 'col-add'], ['− Row', 'row-delete'], ['− Column', 'col-delete']] as const).map(([label, op]) => (
                  <Button key={op} variant="secondary" className="flex-1 min-w-0 h-9" aria-label={label.replace('+', 'Insert').replace('−', 'Delete')} onClick={() => send(op)}><span className="-mx-2">{label}</span></Button>
                ))}
              </div>
            ) : (
            <div className="flex items-center gap-2">
              <Select className="flex-1 min-w-0" aria-label="Line spacing" value={format.spacing ? String(format.spacing) : ''} placeholder="Line spacing" onChange={(v) => send('spacing', Number(v))}
                options={[...new Set([...(format.spacing ? [String(format.spacing)] : []), ...SPACINGS])].map((s) => ({ value: s, label: `Line spacing ${s}` }))} />
              <Button variant="secondary" className="flex-1 min-w-0 h-9" onClick={() => send('clear')}>Clear formatting</Button>
            </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
