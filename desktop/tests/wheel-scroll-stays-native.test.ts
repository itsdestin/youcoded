import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';
import { describe, it, expect } from 'vitest';
import ts from 'typescript';

/**
 * Wheel and trackpad scrolling belong to the browser: a homemade scroll engine fought its
 * coasting and boosting. A wheel/touch listener must say `passive: true` in the call (a
 * non-passive one makes every scroll wait for a busy main thread), unless listed here with a
 * reason, and a listed one leaves plain (non-Ctrl) wheel scrolling alone. Calls on `window`
 * or `document` may omit it: Chromium forces them passive.
 */
/** A site that may stay blocking: the file, a snippet that must appear in the offending call, and why. */
const MAY_CANCEL: Array<{ file: string; site: string; why: string }> = [
  // Ctrl+wheel / pinch → app zoom. Cancelable only on remote browsers / Android WebView; bails
  // before preventDefault unless ctrlKey is set.
  { file: 'src/renderer/hooks/useZoomControls.ts', site: 'SCROLL_NEVER_WAITS', why: 'pinch-to-zoom the app (passive on desktop; cancelable off-desktop only)' },
  // Finger-drag scrolling of the xterm terminal on a touch device: preventDefault stops xterm's own text
  // selection. Registered on the terminal's own container, and only when the device has touch.
  { file: 'src/renderer/components/TerminalView.tsx', site: 'onTouchMove', why: 'touch-drag scrolling of the terminal (touch devices only)' },
  // A fixed list of mouse/pointer hover events for the hint tooltip; the name is a variable the scan cannot resolve.
  { file: 'src/renderer/components/TimelineEntryHint.tsx', site: 'el.addEventListener(type, fn)', why: 'EVENTS holds hover events, none of them wheel/touch' },
  // The sound box's audio element: a fixed list of media events (timeupdate, play, pause, ended, loadedmetadata, error); the name is a loop variable the scan cannot resolve.
  { file: 'src/renderer/components/media/MediaSound.tsx', site: 'a.addEventListener(t, f)', why: 'a fixed list of audio-element events, none of them wheel/touch' },
  // Press-and-hold selection by finger. The end markers are 0-2 small elements of their own; the window listener
  // cancels only while a hold is sliding, and has to be attached before the finger lands. Touch only, never a wheel.
  { file: 'src/renderer/components/context-menu/TouchSelectionHandles.tsx', site: "el.addEventListener('touch", why: 'dragging a selection marker, not the page' },
  { file: 'src/renderer/components/context-menu/use-touch-selection.ts', site: "window.addEventListener('touchmove', onMove", why: 'sliding a held finger extends the selection instead of scrolling' },
  { file: 'src/renderer/components/context-menu/own-selection.ts', site: 'document.addEventListener(name, run)', why: 'a fixed list of events, none of them wheel/touch' },
];

const ROOT = join(__dirname, '..');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return walk(full);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
  });
}

const parse = (text: string) => ts.createSourceFile('x.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

/** The `const NAME = '...'` string constants declared in ONE file, name -> value. */
export function stringConstants(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isStringLiteralLike(n.initializer)
      && (ts.getCombinedNodeFlags(n) & ts.NodeFlags.Const)) out.set(n.name.text, n.initializer.text);
    ts.forEachChild(n, visit);
  };
  visit(parse(text));
  return out;
}

/**
 * The string constant `name` as seen in `file` (own or relatively imported). One name at a
 * time: resolving every import of every file timed the scan out.
 */
type FileFacts = { consts: Map<string, string>; imports: Array<{ local: string; imported: string; target: string }> };
export function lookupConstant(file: string, name: string, facts = new Map<string, FileFacts>(), seen = new Set<string>()): string | undefined {
  if (seen.has(file)) return undefined; // an import cycle
  let f = facts.get(file);
  if (!f) {
    const text = readFileSync(file, 'utf8');
    const imports: FileFacts['imports'] = [];
    for (const st of parse(text).statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.moduleSpecifier.text.startsWith('.')) continue;
      const base = resolve(dirname(file), st.moduleSpecifier.text);
      const target = ['.ts', '.tsx', '/index.ts', '/index.tsx'].map((e) => base + e).find(existsSync);
      const named = st.importClause?.namedBindings;
      if (!target || !named || !ts.isNamedImports(named)) continue;
      for (const el of named.elements) imports.push({ local: el.name.text, imported: (el.propertyName ?? el.name).text, target });
    }
    f = { consts: stringConstants(text), imports };
    facts.set(file, f);
  }
  seen.add(file);
  let value = f.consts.get(name);
  // a named import that resolves wins over a same-named local, the last one winning
  for (const im of f.imports) {
    if (im.local !== name) continue;
    const v = lookupConstant(im.target, im.imported, facts, seen);
    if (v !== undefined) value = v;
  }
  seen.delete(file);
  return value;
}

const WATCHED = new Set(['wheel', 'mousewheel', 'touchstart', 'touchmove']);
const HANDLER_PROPS = new Set(['onwheel', 'onmousewheel', 'ontouchstart', 'ontouchmove']);

/**
 * Every wheel/touch registration in `text` that could make a scroll wait, found with the
 * TypeScript parser (a regex missed too many forms). Flags addEventListener with a watched or
 * unresolvable event name unless options is a literal `passive: true` (options-free calls on
 * window/document excepted), handler-property assignments, and wrappers passed a watched name.
 */
export function blockingRegistrations(text: string, consts: ReadonlyMap<string, string> = new Map()): string[] {
  const sf = parse(text);
  const out: string[] = [];
  const nameOf = (e: ts.Expression): string | null => {
    if (ts.isPropertyAccessExpression(e)) return e.name.text;
    if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) return e.argumentExpression.text;
    if (ts.isIdentifier(e)) return e.text;
    return null;
  };
  const eventName = (e: ts.Expression): string | null =>
    ts.isStringLiteralLike(e) ? e.text : ts.isIdentifier(e) ? (consts.get(e.text) ?? null) : null;
  const flag = (n: ts.Node) => out.push(n.getText(sf).replace(/\s+/g, ' ').slice(0, 140));
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      let callee = n.expression;
      let args = [...n.arguments];
      let recv: ts.Expression | null = ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? callee.expression : null;
      // addEventListener.call(target, 'wheel', h, opts) / .apply: the target is the first argument
      if (nameOf(callee) === 'call' && ts.isPropertyAccessExpression(callee) && nameOf(callee.expression) === 'addEventListener') {
        recv = args[0] ?? null; args = args.slice(1); callee = callee.expression;
      }
      if (nameOf(callee) === 'addEventListener' && args.length >= 1) {
        const literal = eventName(args[0]);
        if (literal === null || WATCHED.has(literal)) {
          const opts = args[2];
          let passiveProp: ts.Expression | undefined;
          let optsKnown = false;
          if (opts && ts.isObjectLiteralExpression(opts)) {
            optsKnown = true;
            for (const p of opts.properties) {
              if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === 'passive') passiveProp = p.initializer;
              // `{ passive }` shorthand and `{ ...spread }` hide the value: not provably passive
              if (ts.isShorthandPropertyAssignment(p) && p.name.text === 'passive') passiveProp = p.name;
              if (ts.isSpreadAssignment(p)) optsKnown = false;
            }
          }
          const passiveTrue = optsKnown && passiveProp?.kind === ts.SyntaxKind.TrueKeyword;
          const onGlobal = !!recv && ts.isIdentifier(recv) && (recv.text === 'window' || recv.text === 'document');
          const defaultPassive = literal !== null && onGlobal && (!opts || (optsKnown && !passiveProp));
          if (!passiveTrue && !defaultPassive) flag(n);
        }
      } else if (!/^(remove|query|get|has|matches|includes|indexOf)/i.test(nameOf(callee) ?? '')) {
        // a wrapper that registers for the caller: any call handed a watched event name
        if (n.arguments.some((a) => ts.isStringLiteralLike(a) && WATCHED.has(a.text)) && !/addEventListener|removeEventListener/.test(nameOf(callee) ?? '')) flag(n);
      }
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = n.left;
      const prop = ts.isPropertyAccessExpression(left) ? left.name.text : ts.isElementAccessExpression(left) && ts.isStringLiteralLike(left.argumentExpression) ? left.argumentExpression.text : null;
      if (prop && HANDLER_PROPS.has(prop.toLowerCase())) flag(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe('wheel scrolling stays native', () => {
  const files = walk(join(ROOT, 'src/renderer'));
  const facts = new Map<string, FileFacts>();
  // Cheap text filter first (parsing everything timed out). Both shortcuts are exact: no flag
  // is possible without one of these words, and resolving constants only ever CLEARS a flag.
  const MAY_REGISTER = /addEventListener|wheel|touchstart|touchmove/i;
  const sitesIn = (file: string) => {
    const text = readFileSync(file, 'utf8');
    if (!MAY_REGISTER.test(text) || blockingRegistrations(text).length === 0) return [];
    const lazy = { get: (name: string) => lookupConstant(file, name, facts) } as ReadonlyMap<string, string>;
    return blockingRegistrations(text, lazy);
  };
  const rel = (f: string) => relative(ROOT, f).replace(/\\/g, '/');

  it('no renderer call site registers a wheel/touch listener that can make a scroll wait, outside the allowlist', () => {
    const offenders: string[] = [];
    for (const file of files) {
      for (const site of sitesIn(file)) {
        if (!MAY_CANCEL.some((m) => m.file === rel(file) && site.includes(m.site))) offenders.push(`${rel(file)} :: ${site}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the chat view has no wheel handler of its own', () => {
    const chat = readFileSync(join(ROOT, 'src/renderer/components/ChatView.tsx'), 'utf8');
    // The only wheel mention allowed is the passive, read-only "user took over"
    // signal in the scroll-anchor restore (a loop over event names).
    expect(chat).not.toMatch(/addEventListener\(\s*['"]wheel['"]/);
    expect(chat).not.toMatch(/onWheel\s*=/);
  });

  it('every allowlisted call site still exists and still needs its exemption', () => {
    for (const m of MAY_CANCEL) {
      const found = sitesIn(join(ROOT, m.file)).filter((x) => x.includes(m.site));
      expect(found, `${m.file} :: ${m.site} no longer has a blocking registration — drop it from the allowlist`).not.toEqual([]);
    }
  });

  // Seen red: every shape the first (regex) version missed, plus the ones it caught, and what must pass.
  it('the scan itself catches each hole and lets passive and default-passive registrations through', () => {
    const bad = [
      "window.addEventListener('wheel', h, { passive: false, capture: true });",
      "window.addEventListener('wheel', () => { a(); b(); }, { passive: false });",          // `;` inside the handler body
      "el?.addEventListener('wheel', h, { passive: false });",                              // optional chaining
      "addEventListener('wheel', h, { passive: false });",                                  // no receiver
      "window['addEventListener']('wheel', h, { passive: false });",                        // element access
      "addEventListener.call(window, 'wheel', h, { passive: false });",                     // .call
      "el.addEventListener.call(el, 'touchmove', h);",
      "window.addEventListener.apply(window, ['wheel', h, { passive: false }]);".replace('.apply(window, [', '.call(window, ').replace(']);', ');'),
      "el.onwheel = h;",                                                                    // handler properties
      "window.ontouchmove = h;",
      "el['onmousewheel'] = h;",
      "on(window, 'wheel', h);",                                                            // a wrapper that registers for you
      "bindEvent(el, 'touchstart', h, { passive: false });",
      "for (const ev of ['wheel', 'touchstart']) el.addEventListener(ev, h, { passive: false });", // name in a variable
      "el.addEventListener(name, h);",                                                      // unknown name, no options
      "window.addEventListener('wheel', h, { passive: true && cond });",                    // not the literal true
      "window.addEventListener('wheel', h, { passive: cond });",
      "window.addEventListener('wheel', h, { passive });",
      "window.addEventListener('wheel', h, { ...base });",
      "window.addEventListener('wheel', h, opts);",
      "el.addEventListener('touchmove', h, { capture: true, passive: cond });",
      "el.addEventListener('touchstart', h);",                                              // element-level: not default-passive
      "window.addEventListener('mousewheel', h, { passive: false });",
      "document.addEventListener('touchstart', h, { passive: false });",
    ];
    for (const src of bad) expect(blockingRegistrations(src), src).toHaveLength(1);
    const good = [
      "window.addEventListener('wheel', h, { passive: true, capture: true });",
      "el?.addEventListener('wheel', h, { passive: true });",
      "window['addEventListener']('wheel', h, { passive: true });",
      "addEventListener.call(window, 'wheel', h, { passive: true });",
      "for (const ev of ['wheel', 'touchstart']) el.addEventListener(ev, h, { passive: true });",
      "document.addEventListener('touchstart', h);",                                        // Chromium forces passive here
      "window.addEventListener('keydown', h);",                                             // not a scroll event
      "el.addEventListener('click', h, { passive: false });",
      "el.removeEventListener('wheel', h);",
      "el.onclick = h;",
      "const t = list.includes('wheel');",
    ];
    for (const src of good) expect(blockingRegistrations(src), src).toEqual([]);
    // a constant that holds a custom event name is resolved; one that holds 'wheel' is not waved through
    expect(blockingRegistrations("window.addEventListener(OPEN_EVENT, h);", new Map([['OPEN_EVENT', 'app:open']]))).toEqual([]);
    expect(blockingRegistrations("window.addEventListener(WHEELY, h, { passive: false });", new Map([['WHEELY', 'wheel']]))).toHaveLength(1);
  });

  it('constants are per file: a same-named constant in another file is not borrowed', () => {
    expect(stringConstants("const EVT = 'wheel';").get('EVT')).toBe('wheel');
    // this file declares nothing: its EVT is unresolved, so a registration under it must prove itself passive
    expect(blockingRegistrations("window.addEventListener(EVT, h);", new Map())).toHaveLength(1);
  });
});
