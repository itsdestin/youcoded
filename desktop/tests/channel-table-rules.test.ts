// The rules of the channel table, all read from the code and the table as text (no handler is run here; the doors'
// behaviour is in channel-table-doors.test.ts). Three parts:
//   1. NO feature channel is served by hand-written code on either door (the scanners, and their self-tests).
//   2. WHO may call what: the exact lists of channels open to a phone, per family group, and which refusal each carries.
//   3. A refused feature has a plain name a phone user can read.
//
// WHY this exists: the table is only the one place a feature lives if nothing else is allowed to grow beside it. A
// stray `ipcMain.handle` / `ipcMain.on` for the computer's windows, or a `case '<feature>:...'` in the phone's switch in
// remote-server.ts, would be a second copy of a feature that drifts from the table's (the exact problem the move fixed).
// This reads the source as code and fails on either, except for the few named, reasoned exceptions below; every
// exception must still exist, so the list can only shrink.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { CHANNEL_TABLE } from '../src/main/ipc/channel-table';
import { HOST_ADMIN_REFUSAL } from '../src/main/ipc/remote-admin';
import { IPC } from '../src/shared/backend-contract';
import { hasFeatureName } from '../src/renderer/remote-unsupported';

const root = path.join(__dirname, '..', 'src', 'main');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []);
}

// WHY (R4-1, closing the R3-8 review leftovers): the first version of this scan only saw `ipcMain.handle/on/once(...)`
// written out in full, and only string `case 'x:y':` labels inside remote-server.ts. Each of those is one easy way round
// the guard (`ipcMain.handleOnce`, `const m = ipcMain; m.handle(...)`, `const { handle } = ipcMain`, `case IPC.X:`, a
// second `switch` in another file). The scanners below take the file's text, so the self-tests at the bottom can feed
// them each evasion and prove every one is caught.

/** What stands for the Electron ipcMain object in this file: bare names (`ipcMain`, a parameter typed `IpcMain*`, a variable assigned from an
 *  alias) and PROPERTY names proven to hold it (`this.bus = ipcMain`, `{ ipc: ipcMain }`, a class field or constructor parameter
 *  property typed `IpcMain*`). Property names are matched by name inside this one file only, so an unrelated `.on(` object that was
 *  never assigned ipcMain is not flagged. (R4-1: the first version also treated every object named `ipc` as ipcMain.) */
function ipcAliases(sf: ts.SourceFile): { names: Set<string>; props: Set<string> } {
  const names = new Set<string>(['ipcMain']);
  const props = new Set<string>();
  const isAlias = (e: ts.Expression | undefined): boolean => !!e && ((ts.isIdentifier(e) && names.has(e.text))
    || (ts.isPropertyAccessExpression(e) && (e.name.text === 'ipcMain' || props.has(e.name.text)))
    || (ts.isParenthesizedExpression(e) && isAlias(e.expression)) || (ts.isAsExpression(e) && isAlias(e.expression))
    || (ts.isNonNullExpression(e) && isAlias(e.expression)));
  const typedIpc = (t: ts.TypeNode | undefined) => !!t && /\bIpcMain\w*\b/.test(t.getText(sf));
  // Several passes so an alias of an alias resolves whatever order the statements are written in.
  for (let pass = 0; pass < 3; pass++) {
    const visit = (n: ts.Node) => {
      if (ts.isParameter(n) && ts.isIdentifier(n.name) && typedIpc(n.type)) {
        names.add(n.name.text);
        if (n.modifiers?.length) props.add(n.name.text); // constructor(private bus: IpcMain) -> this.bus
      }
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && isAlias(n.initializer)) names.add(n.name.text);
      if (ts.isPropertyDeclaration(n) && ts.isIdentifier(n.name) && (isAlias(n.initializer) || typedIpc(n.type))) props.add(n.name.text);
      if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && isAlias(n.initializer)) props.add(n.name.text); // { ipc: ipcMain }
      if (ts.isShorthandPropertyAssignment(n) && names.has(n.name.text)) props.add(n.name.text);                   // { ipcMain }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && isAlias(n.right)) {
        if (ts.isIdentifier(n.left)) names.add(n.left.text);
        else if (ts.isPropertyAccessExpression(n.left)) props.add(n.left.name.text);                               // this.x = ipcMain
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { names, props };
}

// WHY one parse per file: both scanners below read every file of desktop/src/main, and parsing is nearly all of the scan's cost.
// Parsing each file twice made the beforeAll scan time out (over 90 s) once with the machine at load ~80 (2026-11-15); the
// last parse is reused when the same file and text come straight back.
let lastParse: { file: string; text: string; sf: ts.SourceFile } | null = null;
function parse(file: string, text: string): ts.SourceFile {
  if (lastParse && lastParse.file === file && lastParse.text === text) return lastParse.sf;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  lastParse = { file, text, sf };
  return sf;
}

const REGISTERING = new Set(['handle', 'handleOnce', 'on', 'once', 'addListener', 'prependListener', 'prependOnceListener']);

/** Every way of registering an Electron IPC listener, as `channel expression`: the five direct methods on ipcMain or any alias of it,
 *  `ipcMain['handle'](...)`, a registering method pulled off by destructuring or assignment (`const { handle } = ipcMain`, `const h = ipcMain.handle`). */
export function scanIpcRegistrations(file: string, text: string): string[] {
  if (!/ipc|IpcMain/i.test(text)) return [];
  const sf = parse(file, text);
  const aliases = ipcAliases(sf);
  const isIpc = (e: ts.Expression): boolean => (ts.isIdentifier(e) && aliases.names.has(e.text))
    || (ts.isPropertyAccessExpression(e) && (e.name.text === 'ipcMain' || aliases.props.has(e.name.text)))
    || (ts.isParenthesizedExpression(e) && isIpc(e.expression)) || (ts.isNonNullExpression(e) && isIpc(e.expression))
    || (ts.isAsExpression(e) && isIpc(e.expression));
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const method = ts.isPropertyAccessExpression(callee) ? callee.name.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text : '';
      const recv = ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) ? callee.expression : undefined;
      if (recv && REGISTERING.has(method) && isIpc(recv) && n.arguments.length >= 2) out.push(n.arguments[0].getText(sf));
      // `ipcMain[m]('x:y', f)`: a method name chosen at run time can be any registering method.
      if (recv && ts.isElementAccessExpression(callee) && !ts.isStringLiteralLike(callee.argumentExpression) && isIpc(recv)) out.push('<computed method>');
      // `ipcMain.handle.bind(ipcMain)(...)`-style: a registering method detached then called.
      if (recv && ['bind', 'call', 'apply'].includes(method) && ts.isPropertyAccessExpression(recv) && REGISTERING.has(recv.name.text) && isIpc(recv.expression)) out.push(`<detached ${recv.name.text}>`);
    }
    // A registering method taken off without calling it: `const reg = ipcMain.handle`.
    if (ts.isPropertyAccessExpression(n) && REGISTERING.has(n.name.text) && isIpc(n.expression)
      && !(ts.isCallExpression(n.parent) && n.parent.expression === n)
      && !(ts.isPropertyAccessExpression(n.parent) && ['bind', 'call', 'apply'].includes(n.parent.name.text))) out.push(`<detached ${n.name.text}>`);
    // `const { handle } = ipcMain`.
    if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer && isIpc(n.initializer)
      && n.name.elements.some((el) => REGISTERING.has((el.propertyName ?? el.name).getText(sf)))) out.push('<destructured registering method>');
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** What a `case` label looks like when it names a channel: a string with a colon (`'x:y'`); anything that is not a plain literal (`IPC.X`, a
 *  template, a call, a computed expression); an identifier that holds such a string in this file (`const CH = 'x:y'; case CH:`); or an
 *  IMPORTED identifier (its value lives elsewhere, so it cannot be shown to be harmless). Numbers and local numeric/enum tags are not
 *  channels. */
function channelShapedLabel(e: ts.Expression, ctx: { strings: Map<string, string>; imported: Set<string> }): string | null {
  if (ts.isStringLiteralLike(e)) return e.text.includes(':') ? e.text : null;
  if (ts.isNumericLiteral(e) || (ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand))) return null;
  if (ts.isIdentifier(e)) {
    const v = ctx.strings.get(e.text);
    if (v !== undefined) return v.includes(':') ? `<constant ${e.text} = ${v}>` : null;
    return ctx.imported.has(e.text) ? `<imported ${e.text}>` : null;
  }
  return `<computed ${e.getText().slice(0, 40)}>`;
}

/** Every channel-shaped `case` label in a file. `strict` (the phone dispatcher) also reports every non-string label, so `case IPC.X:`
 *  or `case CH:` there cannot hide a channel behind a constant. */
export function scanChannelCases(file: string, text: string, strict = false): string[] {
  if (!/\bcase\b/.test(text)) return [];
  const sf = parse(file, text);
  const ctx = { strings: new Map<string, string>(), imported: new Set<string>() };
  const collect = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isStringLiteralLike(n.initializer)) ctx.strings.set(n.name.text, n.initializer.text);
    if (ts.isImportSpecifier(n)) ctx.imported.add(n.name.text);
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCaseClause(n)) {
      const label = strict ? (ts.isStringLiteralLike(n.expression) ? n.expression.text : `<computed ${n.expression.getText(sf).slice(0, 40)}>`) : channelShapedLabel(n.expression, ctx);
      if (label !== null) out.push(label);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const rel = (file: string) => path.relative(root, file).split(path.sep).join('/');

// WHY the scan runs ONCE and is warmed in beforeAll under its own budget (test-suite-hygiene: a file's one-time cost never lands inside
// the first test): it parses every file of desktop/src/main (measured about 1 s on a quiet machine, over 30 s under full-suite load), and five tests read the result.
// WHY the wall limit is the hang-only one (2026-11-18): it is pure CPU, and a 90 s wall budget still failed at load 58-149.
const SCAN_BUDGET_MS = CPU_BOUND_WALL_LIMIT_MS;
let scanned: { registrations: string[]; cases: string[] } | null = null;
function scan() {
  if (scanned) return scanned;
  const registrations: string[] = [];
  const cases: string[] = [];
  for (const file of sources(root)) {
    const text = fs.readFileSync(file, 'utf8');
    const isDoor = rel(file) === 'remote-server.ts';
    for (const c of scanIpcRegistrations(file, text)) registrations.push(`${rel(file)}: ${c}`);
    // The phone door's own labels are listed bare (that is how the exceptions name them); elsewhere with the file.
    for (const l of scanChannelCases(file, text, isDoor)) cases.push(isDoor ? l : `${rel(file)}: ${l}`);
  }
  return (scanned = { registrations: registrations.sort(), cases: cases.sort() });
}
beforeAll(() => { scan(); }, SCAN_BUDGET_MS);

/** Every Electron-registration in all of desktop/src/main, as `file: channel expression`. */
const ipcRegistrations = () => scan().registrations;

/** Every channel-shaped `case` label anywhere in desktop/src/main, as `label` for remote-server.ts (the phone door) and `file: label` elsewhere. */
const remoteCases = () => scan().cases;

// The exceptions, each with its reason. None is a feature: they are the door's own wiring or connection housekeeping.
const ALLOWED_REGISTRATIONS: Record<string, string> = {
  'ipc/channel-table.ts: def.name':
    'the computer door itself: the ONE place every table entry is registered with Electron',
  'ipc-handlers.ts: IPC.REMOTE_REHYDRATE':
    'connection housekeeping: preload\'s shape parity with the phone\'s Refresh button (the phone\'s Refresh is filled by session:open, one-core R5-2); a window IS the copy and says so here',
  // The hitch recorder (main/hitch-recorder.ts, 2026-10-05) is the one deliberate exception: a recorder of the app's own
  // performance, created in whenReady, listening on a desktop-only fire-and-forget channel no phone can name (the phone door
  // only ever dispatches table entries, and remote-server.ts/remote-shim.ts/Kotlin never mention it: hitch-recorder-wiring.test.ts).
  // The other two are its trace wrapper around ipcMain.handle/on, which names the channel main last started.
  'hitch-recorder.ts: HITCH_CHANNEL':
    'desktop-only: the renderer preload\'s performance batches; not a feature, no phone/Android lane (pinned in hitch-recorder-wiring.test.ts)',
  'hitch-recorder.ts: <detached handle>':
    'the last-IPC-channel trace wraps ipcMain.handle before any handler registers; it only stores a name and a time',
  'hitch-recorder.ts: <detached on>':
    'the last-IPC-channel trace wraps ipcMain.on before any handler registers; it only stores a name and a time',
};
const ALLOWED_CASES: Record<string, string> = {
  'client:ready': 'connection housekeeping: the page is listening, so the host sends the session list, topic names and last status',
  'remote:ping': 'connection housekeeping: the phone\'s wake check',
  'remote:timings': 'connection housekeeping: how long the phone took to show its conversations, for the computer\'s log',
  'remote:request-outcome': 'connection housekeeping: "did my action run?" for a request the phone sent before it lost its connection',
};

describe('no feature channel is served by hand-written code on either door', () => {
  it('the computer door registers only the table and its named exceptions', () => {
    expect(ipcRegistrations().filter((r) => !(r in ALLOWED_REGISTRATIONS))).toEqual([]);
  });

  it('the phone door has a `case` only for its named connection-housekeeping exceptions', () => {
    expect(remoteCases().filter((c) => !(c in ALLOWED_CASES))).toEqual([]);
  });

  it('every exception is still real, so the lists can only shrink', () => {
    expect(Object.keys(ALLOWED_REGISTRATIONS).filter((k) => !ipcRegistrations().includes(k))).toEqual([]);
    expect(Object.keys(ALLOWED_CASES).filter((c) => !remoteCases().includes(c))).toEqual([]);
  });

  it('an exception is never a channel that also has a table entry (the table would shadow or duplicate it)', () => {
    const inTable = new Set(CHANNEL_TABLE.map((d) => d.name));
    expect(Object.keys(ALLOWED_CASES).filter((c) => inTable.has(c))).toEqual([]);
  });

  it('the scan sees real registrations and cases, so an empty result cannot pass for the wrong reason', () => {
    expect(ipcRegistrations().length).toBeGreaterThanOrEqual(Object.keys(ALLOWED_REGISTRATIONS).length);
    expect(remoteCases().length).toBeGreaterThanOrEqual(Object.keys(ALLOWED_CASES).length);
    // The table is the one place features live: it holds the whole of what both doors serve.
    expect(CHANNEL_TABLE.length).toBeGreaterThan(400);
  });
});

// The scanners themselves, fed each way round the guard. Without these an evasion the scanner cannot see would pass silently.
describe('the scanners catch every way round the guard', () => {
  const regs = (code: string) => scanIpcRegistrations('x.ts', `import { ipcMain } from 'electron';\n${code}`);
  it('catches handle, on, once, handleOnce and addListener', () => {
    for (const m of ['handle', 'on', 'once', 'handleOnce', 'addListener']) expect(regs(`ipcMain.${m}('a:b', () => 1);`)).toEqual([`'a:b'`]);
  });
  it('catches an aliased ipcMain, including an alias of an alias and a typed parameter', () => {
    expect(regs(`const m = ipcMain; m.handle('a:b', f);`)).toEqual([`'a:b'`]);
    expect(regs(`const m = ipcMain; const n = m; n.on('a:b', f);`)).toEqual([`'a:b'`]);
    expect(regs(`function r(bus: IpcMain) { bus.handle('a:b', f); }`)).toEqual([`'a:b'`]);
    expect(regs(`ipcMain['handle']('a:b', f);`)).toEqual([`'a:b'`]);
  });
  it('catches a registering method taken off ipcMain', () => {
    expect(regs(`const { handle } = ipcMain; handle('a:b', f);`)).toEqual(['<destructured registering method>']);
    expect(regs(`const reg = ipcMain.handle; reg('a:b', f);`)).toEqual(['<detached handle>']);
    expect(regs(`ipcMain.handle.bind(ipcMain)('a:b', f);`)).toEqual(['<detached handle>']);
  });
  it('catches a property alias (this.x = ipcMain, { ipc: ipcMain }, a typed field or constructor property) and a computed method name', () => {
    expect(regs(`class A { go() { this.bus = ipcMain; this.bus.handle('a:b', f); } }`)).toEqual([`'a:b'`]);
    expect(regs(`const deps = { ipc: ipcMain }; deps.ipc.on('a:b', f);`)).toEqual([`'a:b'`]);
    expect(regs(`class A { private bus: IpcMain; go() { this.bus.once('a:b', f); } }`)).toEqual([`'a:b'`]);
    expect(regs(`class A { constructor(private bus: IpcMain) {} go() { this.bus.handle('a:b', f); } }`)).toEqual([`'a:b'`]);
    expect(regs(`const m = 'handle'; ipcMain[m]('a:b', f);`)).toEqual(['<computed method>']);
    expect(regs(`(ipcMain as any)[m]('a:b', f);`)).toEqual(['<computed method>']);
  });
  it('does not flag an unrelated object that happens to be called ipc or bus', () => {
    expect(regs(`const ipc = makeSocket(); ipc.on('data', f); this.bus.on('x', f);`)).toEqual([]);
  });
  it('catches an identifier case label that holds a channel string, or is imported, outside the phone door', () => {
    expect(scanChannelCases('x.ts', `const CH = 'a:b'; switch (t) { case CH: break; }`)).toEqual(['<constant CH = a:b>']);
    expect(scanChannelCases('x.ts', `import { CH } from './c'; switch (t) { case CH: break; }`)).toEqual(['<imported CH>']);
    expect(scanChannelCases('x.ts', `const T_BOOL = 7; switch (t) { case T_BOOL: break; }`)).toEqual([]);
  });
  it('does not flag cleanup or unrelated receivers', () => {
    expect(regs(`ipcMain.off('a:b', f); ipcMain.removeHandler('a:b'); emitter.on('x', f); window.on('closed', f);`)).toEqual([]);
  });
  it('catches a case that is not a string literal, a channel-shaped case anywhere, and a computed case in the phone door', () => {
    expect(scanChannelCases('x.ts', `switch (t) { case IPC.X: break; }`)).toEqual(['<computed IPC.X>']);
    expect(scanChannelCases('x.ts', ['switch (t) { case `a:$', '{b}`: break; }'].join(''))).toEqual([expect.stringContaining('<computed')]);
    expect(scanChannelCases('x.ts', `switch (t) { case 'a:b': break; case 'plain': break; case 3: break; case T_BOOL: break; }`)).toEqual(['a:b']);
    expect(scanChannelCases('remote-server.ts', `switch (t) { case CH: break; case 'x:y': break; }`, true)).toEqual(['<computed CH>', 'x:y']);
  });
});

// ---- 2. who may call what -------------------------------------------------------------------------------------------------

const phoneOpen = (d: { desktopOnly?: boolean; remoteAllowed?: boolean }) => !d.desktopOnly && d.remoteAllowed !== false;
const openNames = (inGroup: (name: string) => boolean) => CHANNEL_TABLE.filter((d) => inGroup(d.name) && phoneOpen(d)).map((d) => d.name).sort();
const byName = (name: string) => CHANNEL_TABLE.find((d) => d.name === name);

describe('nothing hand-written is left behind for a table name', () => {
  it('no table channel has a remote-server case or an ipcMain.handle of its own (string, double-quoted or IPC.NAME forms)', () => {
    const src = (f: string) => fs.readFileSync(path.join(root, f), 'utf-8');
    const remote = src('remote-server.ts');
    const desktop = src('ipc-handlers.ts');
    const marketplace = src('marketplace-api-handlers.ts'); // account:* used to be registered with double quotes here
    const stray: string[] = [];
    for (const def of CHANNEL_TABLE) {
      const constName = def.name.toUpperCase().replace(/[:-]/g, '_');
      if (remote.includes(`case '${def.name}'`) || desktop.includes(`ipcMain.handle('${def.name}'`)
        || marketplace.includes(`ipcMain.handle("${def.name}"`) || new RegExp(`ipcMain\\.handle\\(IPC\\.${constName}\\b`).test(desktop)) stray.push(def.name);
    }
    expect(stray).toEqual([]);
  });

  it('the table lists the families moved in so far', () => {
    const families = new Set(CHANNEL_TABLE.map((d) => d.name.split(':')[0]));
    for (const f of ['tags', 'folders', 'defaults', 'modes', 'analytics', 'settings', 'office']) expect(families.has(f), f).toBe(true);
  });
});

describe('the last group of channels (document comments .. social): who a phone may call', () => {
  const NEW_FAMILY = /^(docComments|theme|appearance|favorites|game|arcade|zoom|platform|commands|ui|system|terminal|app|performance|attention|shell|dialog|clipboard|window|detach|buddy|integrations|remote|voice|social):|^(session:(detach|drag|drop|replay)|transcript:replay)/;
  const NEW_NAMES = ['ui:action', 'remote:attention-changed'];
  // window:close-request pushes and friends are pushes (no entry); session:destroyed is not part of this group.
  const inGroup = (name: string) => (NEW_FAMILY.test(name) || NEW_NAMES.includes(name)) && name !== 'session:destroyed';
  const entries = CHANNEL_TABLE.filter((d) => inGroup(d.name));

  it('the group holds every channel it did', () => {
    // 12 docComments + 3 theme + 5 appearance + 2 favorites + 2 game + 4 arcade + 4 zoom + platform + commands + 2 ui action + system +
    // terminal + app:restart + 3 performance + 3 attention + 5 shell + 3 dialog + clipboard + 10 window + detach:claim-pending + 8 detach/drag
    // + 16 buddy + 6 integrations + 12 remote admin + 9 voice + 14 social
    expect(entries.length).toBe(131);
  });

  it('exactly these are open to a phone; everything else is refused from the table', () => {
    expect(openNames(inGroup)).toEqual([
      'appearance:broadcast', 'appearance:get', 'appearance:get-favorite-themes', 'appearance:set',
      'arcade:leaderboard', 'arcade:records', 'arcade:room-ticket', 'arcade:status', 'arcade:submit-score',
      // A phone says what it shows, so a reply read there is read everywhere.
      'attention:presence',
      'commands:list',
      'docComments:add', 'docComments:delete', 'docComments:delete-reply', 'docComments:edit', 'docComments:edit-reply', 'docComments:list',
      'docComments:move', 'docComments:reopen', 'docComments:reply', 'docComments:resolve', 'docComments:unwatch', 'docComments:watch',
      'favorites:get', 'favorites:set', 'game:getIncognito', 'game:setIncognito',
      'integrations:configure', 'integrations:connect', 'integrations:install', 'integrations:list', 'integrations:status', 'integrations:uninstall',
      'platform:get',
      'remote:detect-tailscale', 'remote:devices:list', 'remote:get-client-count', 'remote:get-config', 'remote:status',
      'social:accept-request', 'social:block', 'social:cancel-request', 'social:decline-request', 'social:list-blocks', 'social:list-friends', 'social:list-requests', 'social:lookup-handle',
      'social:presence-connect', 'social:presence-disconnect', 'social:presence-send', 'social:send-request', 'social:unblock', 'social:unfriend',
      'theme:list', 'theme:read-file',
      'ui:action',
      'zoom:get', 'zoom:in', 'zoom:out', 'zoom:reset',
    ]);
  });

  it('the four host-administration channels carry the shared refusal; no other refused channel declares one', () => {
    const adminRefused = ['remote:devices:rename', 'remote:devices:unpair', 'remote:set-config', 'remote:set-password'];
    for (const d of entries.filter((e) => !phoneOpen(e))) {
      if (adminRefused.includes(d.name)) expect(d.refusal, d.name).toEqual({ kind: 'reply', payload: { ok: false, error: HOST_ADMIN_REFUSAL } });
      else expect(d.refusal, d.name).toBeUndefined();
    }
    expect(entries.filter((d) => d.refusal).map((d) => d.name).sort()).toEqual(adminRefused);
    // The refusal is a real message (its wording is not pinned); remote:disconnect-client has NO entry, so it falls to the door's own answer.
    expect(HOST_ADMIN_REFUSAL.length).toBeGreaterThan(0);
    expect(byName('remote:disconnect-client')).toBeUndefined();
  });

  it('window, detach, buddy, voice and the rest are computer-only, and the hot drag/pointer channels keep their on/handle shape', () => {
    const computerOnly = entries.filter((d) => !phoneOpen(d) && !d.refusal).map((d) => d.name);
    for (const name of ['window:minimize', 'window:get-id', 'detach:claim-pending', 'session:detach-live', 'session:drop-resolve', 'buddy:show', 'buddy:capture-desktop', 'buddy:install-helper', 'dialog:open-file', 'shell:open-external', 'shell:picture-action', 'clipboard:save-image',
      'voice:start', 'voice:audio', 'performance:set-config', 'app:restart',
      'attention:report', 'system:notify-stack-state', 'ui:action:broadcast']) {
      expect(computerOnly, name).toContain(name);
    }
    for (const name of ['session:drag-window-move', 'session:drag-started', 'session:drag-ended', 'session:drag-dropped', 'session:drag-adopt', 'session:drag-release-stuck',
      'buddy:move-mascot', 'buddy:drag-ended', 'buddy:mascot-hit', 'voice:audio', 'attention:report', 'window:open-detached', 'window:focus-and-switch', 'appearance:broadcast']) {
      expect(byName(name)?.kind, name).toBe('on');
    }
    for (const name of ['session:detach-live', 'session:drop-resolve', 'buddy:show', 'detach:claim-pending']) expect(byName(name)?.kind, name).toBe('handle');
    // The phone-only screen action is not registered with Electron on the computer.
    expect(byName('ui:action')!.remoteOnly).toBe(true);
  });
});

describe('office, dev, update, account, skills, marketplace, first-run, browser: who a phone may call', () => {
  const PUSHES = new Set(['update:progress', 'update:install-progress', 'dev:install-progress']);

  it('the office:* channels are the eighteen there are; a phone may only open, edit and close a file', () => {
    const office = CHANNEL_TABLE.filter((d) => d.name.startsWith('office:'));
    expect(office.map((d) => d.name).sort()).toEqual([
      'office:close', 'office:comments-answer', 'office:comments-changed', 'office:create', 'office:dismiss', 'office:duplicate', 'office:forget-recent', 'office:invoke',
      'office:journal-done', 'office:open', 'office:other-unsaved', 'office:pick', 'office:proceed', 'office:rename', 'office:restore',
      'office:save-copy', 'office:status', 'office:versions',
    ]);
    expect(office.filter((d) => !d.desktopOnly).map((d) => d.name).sort()).toEqual([
      'office:close', 'office:comments-answer', 'office:comments-changed', 'office:invoke', 'office:open', 'office:status',
    ]);
  });

  it('every dev:*, update:* and account:* name in the contract has a table entry, and exactly these are open to a phone', () => {
    const inTable = new Set(CHANNEL_TABLE.map((d) => d.name));
    const names = Object.values(IPC).filter((v) => /^(dev|update|account):/.test(v) && !PUSHES.has(v));
    expect(names.length).toBe(29); // 8 dev + 10 update + 11 account; a new one must be decided here
    expect(names.filter((n) => !inTable.has(n))).toEqual([]);
    expect(openNames((n) => /^(dev|update|account):/.test(n))).toEqual(['account:signed-in', 'account:user', 'dev:diagnostics', 'dev:log-tail', 'dev:submit-issue', 'dev:summarize-issue', 'update:get-auto-install', 'update:get-beta-channel', 'update:set-auto-install', 'update:set-beta-channel']);
    expect(byName('dev:open-session-in')!.desktopOnly).toBe(true);
  });

  it('every skills, marketplace, theme-marketplace and first-run name in the contract has a table entry, and exactly these are open to a phone', () => {
    const FAMILY = /^(skills|marketplace|theme-marketplace|first-run):/;
    const inTable = new Set(CHANNEL_TABLE.map((d) => d.name));
    const names = Object.values(IPC).filter((v) => FAMILY.test(v));
    expect(names.length).toBe(45); // 17 skills + 8 marketplace + 9 theme-marketplace + 11 first-run; a new one must be decided here
    expect(names.filter((n) => !inTable.has(n))).toEqual([]);
    expect(openNames((n) => FAMILY.test(n))).toEqual([
      'marketplace:comment', 'marketplace:get-packages', 'marketplace:theme:like',
      'marketplace:thumb', 'marketplace:thumb:get', 'marketplace:install', 'marketplace:report-item',
      'skills:get-chips', 'skills:get-curated-defaults',
      'skills:get-favorites', 'skills:get-featured', 'skills:updates', 'skills:get-lists', 'skills:set-list', 'skills:create-own',
      'skills:install', 'skills:list', 'skills:list-marketplace', 'skills:publish',
      'skills:search', 'skills:set-chips', 'skills:set-favorite', 'skills:uninstall', 'skills:update',
      'theme-marketplace:detail', 'theme-marketplace:install', 'theme-marketplace:list', 'theme-marketplace:publish',
      'theme-marketplace:resolve-publish-state', 'theme-marketplace:uninstall', 'theme-marketplace:update',
    ].sort());
    // The first-run local-download handlers take no argument (the sessionId they used to be sent was never read).
    for (const name of ['first-run:local-download', 'first-run:resume-local-download']) expect(byName(name)!.handler.length, name).toBe(0);
  });

  // The Google page opens and installing runs on the computer.
  it('a phone may read the Antigravity status and is refused every other Antigravity action, with an answer', () => {
    const family = CHANNEL_TABLE.filter((d) => d.name.startsWith('antigravity:'));
    expect(family.length).toBe(8);
    expect(family.filter(phoneOpen).map((d) => d.name)).toEqual(['antigravity:status']);
    for (const d of family.filter((e) => !phoneOpen(e))) expect((d as any).refusal?.kind, d.name).toBe('reply');
  });

  it('a phone may use the assistant\'s Browser but not its window, sign-ins, saved permissions or shutdown', () => {
    const browser = CHANNEL_TABLE.filter((d) => d.name.startsWith('browser:'));
    // Non-vacuity: a rename of the family or a table that stopped loading it would otherwise leave nothing to check.
    expect(browser.length).toBeGreaterThanOrEqual(20);
    const { BROWSER_OPEN_WINDOW_FOR_HANDOFF, BROWSER_SET_SHOW_WINDOW, BROWSER_REMOVE_SITE, BROWSER_CLEAR_SIGNINS, BROWSER_STOP, BROWSER_CLOSE_SESSION, BROWSER_CHECK_MY_CHROME } = IPC;
    expect(browser.filter((d) => !phoneOpen(d)).map((d) => d.name).sort()).toEqual([
      BROWSER_OPEN_WINDOW_FOR_HANDOFF, BROWSER_SET_SHOW_WINDOW, BROWSER_REMOVE_SITE, BROWSER_CLEAR_SIGNINS, BROWSER_STOP, BROWSER_CLOSE_SESSION, BROWSER_CHECK_MY_CHROME,
    ].sort());
  });
});

// ---- 3. a refused feature has a plain name --------------------------------------------------------------------------------

describe('a refused feature has a plain name a phone user can read', () => {
  // WHY a shrink-only list: these namespaces are refused to a phone but have no plain-language name in
  // renderer/remote-unsupported.ts, so a refusal toast would show the raw channel id. Give one a name and delete its entry here, never add one.
  const UNNAMED = ['analytics', 'app', 'appearance', 'attention', 'browser', 'buddy', 'chatgpt', 'claude-code', 'clipboard',
    'detach', 'first-run', 'network', 'openrouter', 'pages', 'performance', 'remote', 'session', 'shell', 'system', 'ui',
    'update', 'voice', 'window'];
  const refused = CHANNEL_TABLE.filter((d) => !phoneOpen(d));
  const prefixOf = (name: string) => name.split(':')[0];

  it('the not-yet-named list has not grown, is honest, and covers every refused namespace', () => {
    expect(UNNAMED.length).toBeLessThanOrEqual(25);
    const missing = [...new Set(refused.filter((d) => !hasFeatureName(d.name)).map((d) => prefixOf(d.name)))].filter((p) => !UNNAMED.includes(p));
    expect(missing).toEqual([]);
    // Honest: each entry is still refused and still unnamed.
    expect(UNNAMED.filter((p) => !refused.some((d) => prefixOf(d.name) === p && !hasFeatureName(d.name)))).toEqual([]);
  });

  it('the developer-tools namespace in particular reads as a name, not a channel id', () => {
    expect(refused.some((d) => d.name.startsWith('dev:'))).toBe(true);
    for (const d of refused.filter((e) => e.name.startsWith('dev:'))) expect(hasFeatureName(d.name), d.name).toBe(true);
  });
});
