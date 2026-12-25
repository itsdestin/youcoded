// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PHONE_SCRIPT } from '../src/main/office/office-phone-page';

describe('PHONE_SCRIPT, a double tap on a cell', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('raises the keyboard and puts the cursor after the text, without pressing a key, which in an empty cell jumps to the last column', () => {
    const calls: Record<string, (v: unknown) => void> = {};
    const moveCursor = vi.fn();
    const api = {
      asc_registerCallback: (name: string, f: (v: unknown) => void) => { calls[name] = f; },
      asc_setCellFontSize: () => {}, asc_setZoom: () => {}, asc_getWorksheetsCount: () => 0, asc_getActiveWorksheetIndex: () => 0, asc_getCellInfo: () => null,
      wb: { isCellEditMode: true, cellEditor: { _moveCursor: moveCursor } },
    };
    window.history.replaceState(null, '', '/?phone=1');
    Object.assign(window, { __ycDrawn: true, __ycEditorWindow: () => window, Asc: { editor: api, c_oAscCellEditorState: { editStart: 1 } } });
    const typing = document.createElement('textarea');
    typing.id = 'area_id';
    document.body.appendChild(typing);
    typing.focus();
    const pressed = vi.fn();
    document.addEventListener('keydown', pressed);
    const focused = vi.fn();
    typing.addEventListener('focus', focused);

    new Function(PHONE_SCRIPT)();
    vi.advanceTimersByTime(3000);
    document.dispatchEvent(new Event('touchend'));
    document.dispatchEvent(new Event('touchend'));
    calls.asc_onEditCell(1);
    vi.advanceTimersByTime(200);

    expect(moveCursor).toHaveBeenCalledWith(-4);
    expect(pressed).not.toHaveBeenCalled();
    expect(focused).toHaveBeenCalled(); // a phone raises its keyboard only for a fresh focus
  });
});

describe('PHONE_SCRIPT, a cell being typed in', () => {
  const say = (type: string) => window.dispatchEvent(new MessageEvent('message', { source: window.parent, data: { type } }));
  function sheet() {
    const closed = vi.fn(() => true);
    class Api { wb = { isCellEditMode: true }; asc_registerCallback() {} asc_closeCellEditor() { return closed(); } }
    const api = new Api();
    window.history.replaceState(null, '', '/');
    Object.assign(window, { Asc: { editor: api } });
    new Function(PHONE_SCRIPT)();
    // The editor closes the cell itself on every save (sdkjs asc_Save), in the same message.
    window.addEventListener('message', (e) => { if (e.data.type === 'yc:office-save') api.asc_closeCellEditor(); }, { once: true });
    return { api, closed };
  }

  it('stays open through an autosave, and can be closed again afterwards', async () => {
    const { api, closed } = sheet();
    say('yc:office-save');
    expect(closed).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 5));
    api.asc_closeCellEditor();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it.each(['yc:office-journal', 'yc:office-finish-typing'])('is finished by %s', (type) => {
    const { closed } = sheet();
    say(type);
    expect(closed).toHaveBeenCalled();
  });
});
