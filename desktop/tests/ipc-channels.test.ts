import { describe, test, it, expect } from 'vitest';
import { IPC } from '../src/shared/backend-contract';
import path from 'path';
// WHY: readSourceFile aliases guard-scope's readSource (CRLF-normalising) — the
// local `readSource` name below is this file's own long-standing wrapper.
import { readSource as readSourceFile } from './helpers/guard-scope';
import { PAGE_SOCKET_CHANNELS, PAGE_VIDEO_CHANNELS } from '../src/shared/pages-types';
import { bridgeSource } from './helpers/bridge-source';

// Both bridges must name channels the way shared/backend-contract.ts does. Requests the two share are typed from
// the channel table; these checks cover what each side still writes by hand.

const readSource = (...parts: string[]) => readSourceFile(path.join(__dirname, '..', ...parts));

/** NAME → channel string for one map. Anchored to line start and a CONSTANT-shaped name, or words in the maps'
 *  comments count as constants. */
function ipcConstants(source: string, decl: RegExp): Map<string, string> {
  // Anchored to `} as const;` at line start: a `[^}]+` body stops at a `}` inside a comment and truncates the map.
  const block = source.match(decl);
  const out = new Map<string, string>();
  if (!block) return out;
  const entry = /^\s*([A-Z][A-Z0-9_]*)\s*:\s*'([^']+)'/gm;
  let m: RegExpExecArray | null;
  while ((m = entry.exec(block[1])) !== null) out.set(m[1], m[2]);
  return out;
}

describe('hand-written preload channels', () => {
  // WHY: ipcRenderer takes any string, so a mistyped literal type-checks and the request is never answered.
  it('every channel preload names as a literal is in the contract', () => {
    const literals = [...readSource('src', 'main', 'preload.ts').matchAll(/(?:ipcRenderer\.\w+|browserInvoke|browserOn)(?:<[^>]*>)?\(\s*'([^']+)'/g)].map((m) => m[1]);
    expect(literals.length).toBeGreaterThan(5);
    expect(literals.filter((ch) => !(Object.values(IPC) as string[]).includes(ch))).toEqual([]);
  });
});

// These channel families are one channel-table entry each (main/ipc/<file>.ts): no hand-written ipcMain.handle may
// remain, and no leftover `case` in remote-server.ts (the table answers first).
function expectTableEntry(file: string, konst: string, channel: string): void {
  const entries = readSourceFile(path.join(__dirname, '..', 'src', 'main', 'ipc', `${file}.ts`));
  expect(entries, `${channel}: no entry in ipc/${file}.ts`).toContain(`name: IPC.${konst},`);
  expect(readSourceFile(path.join(__dirname, '..', 'src', 'main', 'ipc-handlers.ts')), `${channel}: still hand-registered in ipc-handlers.ts`)
    .not.toContain(`ipcMain.handle(IPC.${konst}`);
  expect(readSourceFile(path.join(__dirname, '..', 'src', 'main', 'remote-server.ts')), `${channel}: leftover case in remote-server.ts`)
    .not.toContain(`case '${channel}'`);
}

// Android runs the desktop backend. Comments below naming SessionService.kt or Android stubs describe a retired app.
describe('IPC channel consistency', () => {
  const preloadSource = bridgeSource('preload');
  const typesSource = readSource('src', 'shared', 'backend-contract.ts');
  const preloadIpc = ipcConstants(preloadSource, /const IPC\s*=\s*\{([\s\S]*?)\n\} as const;/);
  const typesIpc = ipcConstants(typesSource, /export const IPC\s*=\s*\{([\s\S]*?)\n\} as const;/);

  test('handoff channels are served by both desktop transports through the table', () => {
    const host = readSource('src', 'main', 'remote-server.ts');
    // Both desktop doors serve handoff:* from one table entry each.
    const entries = readSource('src', 'main', 'ipc', 'handoff.ts');
    const shim = bridgeSource('shim');
    for (const [name, action] of Object.entries({ HANDOFF_BEGIN: 'begin', HANDOFF_STATUS: 'status',
      HANDOFF_WAIT: 'wait', HANDOFF_RETRY: 'retry', HANDOFF_SAVED_COPY: 'saved-copy', HANDOFF_FORCE: 'force',
      HANDOFF_CANCEL: 'cancel' })) {
      const channel = `handoff:${action}`;
      expect(preloadIpc.get(name)).toBe(channel);
      expect(typesIpc.get(name)).toBe(channel);
      expect(entries).toContain(`IPC.${name}`);
      expect(host).not.toContain(`case '${channel}':`);
      expect(shim).toContain(`invoke('${channel}'`);
    }
  });

  // Channels preload passes to ipcRenderer directly, outside its map: many are legitimate, so report, don't assert.
  test('inline ipcRenderer channel strings are reported, not asserted', () => {
    const inline = new Set<string>();
    const pattern = /ipcRenderer\.\w+\('([^']+)'/g;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(preloadSource)) !== null) inline.add(m[1]);
    const known = new Set([...typesIpc.values(), ...preloadIpc.values()]);
    const unlisted = [...inline].filter((ch) => !known.has(ch) && !ch.includes(':output:'));
    if (unlisted.length > 0) {
      console.warn('preload.ts calls these channels without a map entry:', unlisted);
    }
    expect(inline.size).toBeGreaterThan(0);
  });
});

// Regression net for the dev:* IPC channels introduced by the
// Settings → Development feature. All three platforms must carry identical
// type strings.
describe('dev:* channel parity', () => {
  // Derived from shared/backend-contract.ts, so a new dev:* channel cannot escape these assertions.
  const ALL_DEV_TYPES = [...ipcConstants(
    readSource('src', 'shared', 'backend-contract.ts'),
    /export const IPC\s*=\s*\{([\s\S]*?)\n\} as const;/,
  ).values()].filter(v => v.startsWith('dev:'));

  // Desktop-only by decision: workspace setup needs git and a shell (remote-unsupported.ts refuses the 'dev:' namespace).
  const DESKTOP_ONLY = new Set(['dev:setup-workspace', 'dev:setup-status', 'dev:setup-clear']);
  const NEW_TYPES = ALL_DEV_TYPES.filter(t => !DESKTOP_ONLY.has(t));

  // Desktop-only must be a REFUSAL, not an omission: remote-shim.ts's `dev` namespace is hand-built, so a channel left
  // out is `undefined` and the user reads "…is not a function".
  it('a desktop-only dev channel is refused on remote, never merely missing', () => {
    const preload = bridgeSource('preload');
    const shim = bridgeSource('shim');
    const unsupported = readSource('src', 'renderer', 'remote-unsupported.ts');
    for (const t of DESKTOP_ONLY) {
      expect(preload, `${t} must exist on desktop`).toContain(`'${t}'`);
      // Present in the shim = it reaches invoke(), so the server answers
      // `unsupported` and the shim rejects with a message plainMessage can read.
      expect(shim, `${t} must route through the shim so remote REFUSES it`).toContain(`'${t}'`);
    }
    // …and the namespace has a plain-language name, or the refusal is a channel id.
    expect(unsupported).toContain("'dev:'");
  });

  it('all dev:* types are declared in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });

  it('all dev:* types are referenced in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });

});

// account:* channel strings must match on all surfaces, with no leftover marketplace:auth:* prefix. shell:open-external
// needs a handler on Android too: the file:// window.open fallback silently does nothing.
describe('shell:open-external channel parity', () => {
  const readFrom = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('is declared in preload.ts and invoked by remote-shim.ts', () => {
    expect(bridgeSource('preload')).toContain("'shell:open-external'");
    expect(bridgeSource('shim')).toContain("invoke('shell:open-external'");
  });

  it('every surface gates on the SCHEME, http/https only', () => {
    // The scheme check is the security boundary for a model-chosen URL: file:, intent: and javascript: must never
    // reach an opener.
    expect(readFrom('src', 'main', 'ipc', 'shell.ts')).toMatch(/\^https\?:\\\/\\\//);
  });
});

describe('account:* channel parity', () => {
  const NEW_TYPES = [
    'account:start', 'account:poll', 'account:signed-in', 'account:user',
    'account:refresh', 'account:sign-out', 'account:sign-out-all', 'account:update-profile', 'account:set-handle', 'account:delete',
    // Data export lives in the account group.
    'account:export',
  ];
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('all account:* types are declared in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });
  it('all account:* types are referenced in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });
  it('all account:* types are served by the channel table (main/ipc/account.ts)', () => {
    // The handlers live in ipc/account.ts.
    const src = read('src', 'main', 'ipc', 'account.ts');
    for (const t of NEW_TYPES) expect(src).toContain(`IPC.${t.toUpperCase().replace(/[:-]/g, '_')}`);
    expect(read('src', 'main', 'marketplace-api-handlers.ts')).not.toMatch(/ipcMain\.handle\(\s*"account:/);
  });
  it('no marketplace:auth:* strings remain anywhere', () => {
    for (const p of [['src','main','preload.ts'],['src','renderer','remote-shim.ts'],['src','main','marketplace-api-handlers.ts']] as const) {
      expect(read(...p)).not.toContain('marketplace:auth:');
    }
  });
});

// social:* (friends, requests, blocks) channel strings must match across surfaces. account:export rides the account:*
// block. The Browser: every browser:* request channel is one desktopOnly table entry (main/ipc/browser.ts) and is
// present in preload and remote-shim, which rejects through the host's refusal.
describe('every push the phone page listens for is one it lets in', () => {
  it('subscribed channels are on the plain list or have a case of their own', () => {
    const shim = readSource('src', 'renderer', 'remote-shim.ts');
    const plain = /const PLAIN_PUSHES[\s\S]*?\n\]\);/.exec(shim)![0];
    const listened = [...shim.matchAll(/\bsubscribe\('([^']+)'\)/g)].map((m) => m[1]);
    expect(listened.length).toBeGreaterThan(10);
    expect(listened.filter((c) => !plain.includes(`'${c}'`) && !shim.includes(`case '${c}'`))).toEqual([]);
  });
});

describe('browser:* channel parity', () => {
  const contract = readSource('src', 'shared', 'backend-contract.ts');
  const REQUESTS = [...contract.matchAll(/^\s*(BROWSER_[A-Z_]+):\s*'(browser:[^']+)'/gm)]
    .filter(([, k]) => !['BROWSER_STATE_CHANGED', 'BROWSER_FRAME', 'BROWSER_INFO_CHANGED'].includes(k));
  it('names twenty-one request channels (non-vacuity)', () => {
    expect(REQUESTS.length).toBe(21);
  });
  // A phone watches and uses the pages and answers cards; the window, sign-ins, saved permissions and settings stay here.
  const COMPUTER_ONLY = ['BROWSER_OPEN_WINDOW_FOR_HANDOFF', 'BROWSER_SET_SHOW_WINDOW', 'BROWSER_REMOVE_SITE', 'BROWSER_CLEAR_SIGNINS', 'BROWSER_STOP', 'BROWSER_CLOSE_SESSION', 'BROWSER_CHECK_MY_CHROME'];
  it('only the ones a phone may use are open to it, and each is in preload and remote-shim', () => {
    const table = readSource('src', 'main', 'ipc', 'browser.ts');
    const preload = bridgeSource('preload');
    const shim = bridgeSource('shim');
    for (const [, konst, channel] of REQUESTS) {
      if (!COMPUTER_ONLY.includes(konst)) expect(table, `${channel}: must reach a phone`).toMatch(new RegExp(`name: IPC\\.${konst}, kind: '(handle|on)',\\n`));
      else expect(table, `${channel}: no desktopOnly entry`).toMatch(new RegExp(`name: IPC\\.${konst}, kind: '(handle|on)', desktopOnly: true`));
      expect(preload, `${channel}: not in preload`).toContain(`IPC.${konst}`);
      expect(shim, `${channel}: not in remote-shim`).toContain(`'${channel}'`);
    }
  });
});

describe('social:* channel parity', () => {
  const NEW_TYPES = [
    'social:lookup-handle', 'social:send-request', 'social:list-requests',
    'social:accept-request', 'social:decline-request', 'social:cancel-request',
    'social:list-friends', 'social:unfriend', 'social:block', 'social:unblock',
    'social:list-blocks',
    // Presence socket (Task 6). The three invoke channels + the one push channel.
    // social:presence-event's desktop-main surface is social-handlers.ts (the
    // broadcaster), so the standard four-file assertion holds for all four.
    'social:presence-connect', 'social:presence-disconnect', 'social:presence-send',
    'social:presence-event',
  ];
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('all social:* types are declared in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });
  it('all social:* types are referenced in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });
  it('all social:* request types are served by one channel-table entry each, with no hand-written copy left', () => {
    // main/ipc/social.ts holds the entries. social:presence-event is a push to windows, not a request.
    for (const t of NEW_TYPES.filter((n) => n !== 'social:presence-event')) {
      expectTableEntry('social', konstOf(t), t);
      expect(read('src', 'main', 'social-handlers.ts'), `${t} is still registered by hand in social-handlers.ts`).not.toContain(`ipcMain.handle("${t}"`);
    }
  });
});

// native:retry must match on every surface: a dead Retry on a red stalled card is worse than no card.
describe('native:retry channel parity', () => {
  const CHANNEL = 'native:retry';
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('is declared in shared/backend-contract.ts', () => {
    expect(read('src', 'shared', 'backend-contract.ts')).toContain(`'${CHANNEL}'`);
  });
  it('is declared in preload.ts', () => {
    expect(bridgeSource('preload')).toContain(`'${CHANNEL}'`);
  });
  // One table entry serves windows and phones.
  it('is served by one channel-table entry (main/ipc/native.ts)', () => {
    expect(read('src', 'main', 'ipc', 'native.ts')).toContain('IPC.NATIVE_RETRY');
  });
  it('is referenced in remote-shim.ts', () => {
    expect(bridgeSource('shim')).toContain(`'${CHANNEL}'`);
  });
  it('has no leftover case in remote-server.ts (the table answers first)', () => {
    expect(read('src', 'main', 'remote-server.ts')).not.toContain(`case '${CHANNEL}'`);
  });
});

// native:continue-turn (the error card's Try again and the step limit's Keep going): same surfaces as native:retry.
describe('native:continue-turn channel parity', () => {
  const CHANNEL = 'native:continue-turn';
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));
  it('is declared in shared/backend-contract.ts and preload.ts', () => {
    expect(read('src', 'shared', 'backend-contract.ts')).toContain(`'${CHANNEL}'`);
    expect(bridgeSource('preload')).toContain(`'${CHANNEL}'`);
  });
  it('is served by one channel-table entry (main/ipc/native.ts) and referenced in remote-shim.ts', () => {
    expect(read('src', 'main', 'ipc', 'native.ts')).toContain('IPC.NATIVE_CONTINUE_TURN');
    expect(bridgeSource('shim')).toContain(`'${CHANNEL}'`);
    expect(read('src', 'main', 'remote-server.ts')).not.toContain(`case '${CHANNEL}'`);
  });
});

// session:menu-lock: the lease for answering a Claude Code menu by verified navigation (main/menu-answer-lock.ts).
// A host that dropped it would let a window and a phone both type into one startup dialog, combining into an answer
// neither chose. Both doors must share ONE host instance, or each grants its own lease.
describe('session:menu-lock channel parity', () => {
  const CHANNEL = 'session:menu-lock';
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('is declared in shared/backend-contract.ts and preload.ts under the same constant', () => {
    expect(read('src', 'shared', 'backend-contract.ts')).toMatch(/SESSION_MENU_LOCK:\s*'session:menu-lock'/);
    expect(bridgeSource('preload')).toMatch(/SESSION_MENU_LOCK:\s*'session:menu-lock'/);
  });
  it('is invoked by preload.ts', () => {
    expect(bridgeSource('preload')).toMatch(/ipcRenderer\.invoke\(IPC\.SESSION_MENU_LOCK\b/);
  });
  // The one shared host lock is asserted where the table entry is (main/ipc/session.ts).
  it('is served by one channel-table entry over the shared host lock', () => {
    expect(read('src', 'main', 'ipc', 'session.ts')).toMatch(/IPC\.SESSION_MENU_LOCK,[^\n]*menuAnswerLock\.handle\(/);
    expect(read('src', 'main', 'remote-server.ts')).not.toContain("case 'session:menu-lock'");
  });
  it('is invoked by remote-shim.ts', () => {
    expect(bridgeSource('shim')).toContain(`invoke('${CHANNEL}'`);
  });
});

// Regression net for the update:changelog IPC channel introduced by the
// UpdatePanel popup feature. All three platforms must carry identical
// type strings — drift would silently break changelog fetch on one side.
describe('update:changelog channel parity', () => {
  const NEW_TYPES = [
    'update:changelog',
  ];

  it('update:changelog type is declared in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });

  it('update:changelog type is referenced in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });

});

// analytics:* (anonymous install and DAU/MAU telemetry opt-out) channel strings must match across surfaces.
describe('analytics:* channel parity', () => {
  const NEW_TYPES = [
    'analytics:get-opt-in',
    'analytics:set-opt-in',
  ];

  it('both analytics:* types are declared in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });

  it('both analytics:* types are referenced in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });

});

// system:notify-stack-state flows React → Android (HostJsBridge) and system:back flows Android → React; both names
// must appear literally in their files.
describe('system:back and system:notify-stack-state parity', () => {
  // The Kotlin side is HostJsBridge.kt: the stack state arrives as a host message; back is pushed to the page.
  const sites = {
    'preload.ts': bridgeSource('preload'),
    'types.ts': readSourceFile(path.join(__dirname, '../src/shared/backend-contract.ts')),
    'remote-shim.ts': bridgeSource('shim'),
    'HostJsBridge.kt': readSourceFile(path.join(__dirname, '../../app/src/main/kotlin/com/youcoded/app/bridge/HostJsBridge.kt')),
  };
  test.each(['system:notify-stack-state', 'system:back'])('%s appears in every file that carries it', (channel) => {
    for (const [siteName, source] of Object.entries(sites)) {
      expect(source, `expected '${channel}' to appear in ${siteName}`).toContain(channel);
    }
  });
});

describe('performance:* and app:restart parity', () => {
  const channels = ['performance:get-config', 'performance:set-config', 'app:restart'];

  it('all three types are declared in preload.ts', () => {
    const preload = bridgeSource('preload');
    for (const ch of channels) {
      expect(preload, `${ch} missing from preload.ts`).toContain(`'${ch}'`);
    }
  });

  it('all three types are referenced in remote-shim.ts', () => {
    const shim = bridgeSource('shim');
    for (const ch of channels) {
      expect(shim, `${ch} missing from remote-shim.ts`).toContain(`'${ch}'`);
    }
  });

});

// artifacts:* request channels. The push 'artifacts:changed' needs no ipcMain.handle.
// The contract constant for a channel name (artifacts:list-session -> ARTIFACTS_LIST_SESSION).
const konstOf = (channel: string) => channel.toUpperCase().replace(/[:-]/g, '_');

describe('artifact IPC parity', () => {
  // artifacts:download is the phone's own file save, not part of this family's bridge.
  const channels = Object.values(IPC).filter((v) => v.startsWith('artifacts:') && v !== 'artifacts:download');

  // Resolve paths relative to the desktop directory (where vitest is invoked from)
  const preload = bridgeSource('preload');
  const shim = bridgeSource('shim');

  for (const channel of channels) {
    it(`channel ${channel} is referenced in preload.ts`, () => {
      expect(preload, `${channel} missing from preload.ts`).toContain(channel);
    });

    it(`channel ${channel} is referenced in remote-shim.ts`, () => {
      expect(shim, `${channel} missing from remote-shim.ts`).toContain(channel);
    });

    if (channel !== 'artifacts:changed') {
      // Push events need no handler. Request channels: one table entry each (main/ipc/artifacts.ts).
      it(`channel ${channel} is served by one channel-table entry`, () => {
        expectTableEntry('artifacts', konstOf(channel), channel);
      });
    }

  }
});

// Regression net for the project:* IPC channels (Project View redesign).
// Desktop is authoritative in v1; SessionService.kt carries stub cases so the
// type strings stay in parity (handlers return not-implemented-on-mobile).
describe('project:* channel parity', () => {
  const NEW_TYPES = ['project:list-conversations', 'project:repo-info', 'project:list-context', 'project:read-context-file', 'project:write-context-file'];

  it('declared in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });
  it('referenced in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });
  // One table entry each (main/ipc/project.ts).
  it('served by one channel-table entry each, with no hand-written copy left', () => {
    for (const t of NEW_TYPES) expectTableEntry('project', konstOf(t), t);
  });
});

// Session references. NOT gated on native.supported: a phone must still be able to ask and get the clean
// not-implemented answer that makes the shared UI fall back to plain shell output.
describe('chatsearch:* channel parity', () => {
  const NEW_TYPES = ['chatsearch:resolve', 'chatsearch:read'];

  it('declared in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });
  it('referenced in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src).toContain(`'${t}'`);
  });
  // One table entry each (main/ipc/chatsearch.ts), served to windows and phones.
  it('served by one channel-table entry each, with no hand-written copy left', () => {
    for (const t of NEW_TYPES) expectTableEntry('chatsearch', konstOf(t), t);
  });
});

// Cross-device sync spaces: desktop only. preload, remote-shim and remote-server carry the literal string; the host
// side registers via the IPC.* constant.
describe('syncspaces:* channel parity (desktop surfaces)', () => {
  const channels: Array<[string, string]> = [
    ['syncspaces:status', 'IPC.SYNC_SPACES_STATUS'],
    ['syncspaces:enable', 'IPC.SYNC_SPACES_ENABLE'],
    ['syncspaces:sync-now', 'IPC.SYNC_SPACES_SYNC_NOW'],
    ['syncspaces:create-project', 'IPC.SYNC_SPACES_CREATE_PROJECT'],
    ['syncspaces:import-project', 'IPC.SYNC_SPACES_IMPORT_PROJECT'],
    ['syncspaces:rename-project', 'IPC.SYNC_SPACES_RENAME_PROJECT'],
    ['syncspaces:set-project-description', 'IPC.SYNC_SPACES_SET_PROJECT_DESCRIPTION'],
    ['syncspaces:stop-project', 'IPC.SYNC_SPACES_STOP_PROJECT'],
    ['syncspaces:remove-project', 'IPC.SYNC_SPACES_REMOVE_PROJECT'],
    // Plan 2b Task 11 — conversation leases + device registry. Full four-surface
    // desktop parity (preload / remote-shim / ipc-handlers constant / remote-server).
    ['syncspaces:lease-query', 'IPC.SYNC_SPACES_LEASE_QUERY'],
    ['syncspaces:lease-takeover', 'IPC.SYNC_SPACES_LEASE_TAKEOVER'],
    ['syncspaces:lease-force', 'IPC.SYNC_SPACES_LEASE_FORCE'],
    ['syncspaces:list-devices', 'IPC.SYNC_SPACES_LIST_DEVICES'],
    ['syncspaces:rename-device', 'IPC.SYNC_SPACES_RENAME_DEVICE'],
    ['syncspaces:remove-device', 'IPC.SYNC_SPACES_REMOVE_DEVICE'],
  ];
  const preload = bridgeSource('preload');
  const shim = bridgeSource('shim');
  // Both host halves are one table entry (main/ipc/sync-spaces.ts); channel-table-families.test.ts covers both doors.
  const table = readSourceFile(path.join(__dirname, '../src/main/ipc/sync-spaces.ts'));
  for (const [ch, constant] of channels) {
    it(`${ch} present in preload, remote-shim and the channel table`, () => {
      expect(preload).toContain(ch);
      expect(shim).toContain(ch);
      expect(table).toContain(constant);
    });
  }
  it('syncspaces:event push channel present in preload + remote-shim', () => {
    expect(preload).toContain('syncspaces:event');
    expect(shim).toContain('syncspaces:event');
  });

  // session:moved is a PUSH event (Task 8 broadcasts it), NOT a request — so it
  // has no ipc-handlers/Kotlin request handler. Assert only the two surfaces that
  // CONSUME it: preload (ipcRenderer.on) + remote-shim (addListener push routing).
  it('session:moved push channel present in preload + remote-shim', () => {
    expect(preload).toContain('session:moved');
    expect(shim).toContain('session:moved');
  });
});

// folders:set-description: saved folders are local-only, so parity is desktop-only.
describe('folders:set-description channel parity (desktop surfaces)', () => {
  const channels: Array<[string, string]> = [
    ['folders:set-description', 'IPC.FOLDERS_SET_DESCRIPTION'],
  ];
  const preload = bridgeSource('preload');
  const shim = bridgeSource('shim');
  // Both host halves are one table entry (main/ipc/folders.ts).
  const table = readSourceFile(path.join(__dirname, '../src/main/ipc/folders.ts'));
  for (const [ch, constant] of channels) {
    it(`${ch} present in preload, remote-shim and the channel table`, () => {
      expect(preload).toContain(ch);
      expect(shim).toContain(ch);
      expect(table).toContain(constant);
    });
  }

});

// Connect-GitHub modal (device flow): request channels on every desktop surface. The github:connect-done PUSH is
// asserted only where it is consumed (preload, remote-shim).
describe('github:* channel parity (desktop surfaces)', () => {
  const channels: Array<[string, string]> = [
    ['github:status', 'IPC.GITHUB_STATUS'],
    ['github:connect-start', 'IPC.GITHUB_CONNECT_START'],
    ['github:connect-cancel', 'IPC.GITHUB_CONNECT_CANCEL'],
    ['github:install-gh', 'IPC.GITHUB_INSTALL_GH'],
    // Deletes the app's stored token.
    ['github:disconnect', 'IPC.GITHUB_DISCONNECT'],
  ];
  const preload = bridgeSource('preload');
  const shim = bridgeSource('shim');
  // One table entry serves both doors (main/ipc/github.ts).
  const table = readSourceFile(path.join(__dirname, '../src/main/ipc/github.ts'));
  for (const [ch, constant] of channels) {
    it(`${ch} present in preload, remote-shim and the channel table`, () => {
      expect(preload).toContain(ch);
      expect(shim).toContain(ch);
      expect(table).toContain(constant);
    });
  }

  // github:connect-done is a PUSH event (main broadcasts it when the flow settles),
  // NOT a request — no Kotlin/ipc-handlers request handler. Assert only the two
  // surfaces that CONSUME it: preload (ipcRenderer.on) + remote-shim (dispatch).
  it('github:connect-done push channel present in preload + remote-shim', () => {
    expect(preload).toContain('github:connect-done');
    expect(shim).toContain('github:connect-done');
  });
});

// preload and remote-shim both expose window.claude.native.supported (the renderer gates the runtime selector on it).
// A plain boolean with no IPC round-trip, so only the shape is pinned.
describe('native runtime capability parity', () => {
  it('preload.ts exposes native.supported', () => {
    const src = bridgeSource('preload');
    expect(src).toMatch(/native:\s*\{/);
    expect(src).toMatch(/supported:/);
  });
  it('remote-shim.ts exposes native.supported: false', () => {
    const src = bridgeSource('shim');
    expect(src).toMatch(/native:\s*\{/);
    expect(src).toMatch(/supported:\s*false/);
  });
});

describe('native:*/provider:* channel parity', () => {
  const NEW_TYPES = [
    'native:send', 'native:interrupt', 'native:set-binding', 'native:switch-model', 'native:set-permission-mode',
    // Task 14 — read-side mode fetch that seeds the chip on create/resume.
    'native:get-permission-mode', 'native:get-step-guard', 'native:set-step-guard', 'native:get-spend-pause', 'native:set-spend-pause', 'native:get-auto-check', 'native:set-auto-check', 'native:sessions-list',
    'native:get-context-preferences', 'native:set-context-preferences',
    // Task 11 — cancel/edit a queued-but-not-yet-sent message.
    'native:queue-remove',
    // M3 item 2 — user-initiated /compact for a native session.
    'native:compact', 'native:clear',
    'provider:list', 'provider:upsert', 'provider:remove', 'provider:test', 'provider:set-key', 'provider:catalog', 'provider:services', 'provider:refresh-catalog',
  ];
  const CHANNEL_TO_CONST: Record<string, string> = {
    'native:send': 'IPC.NATIVE_SEND', 'native:interrupt': 'IPC.NATIVE_INTERRUPT',
    'native:set-binding': 'IPC.NATIVE_SET_BINDING', 'native:set-permission-mode': 'IPC.NATIVE_SET_PERMISSION_MODE',
    'native:switch-model': 'IPC.NATIVE_SWITCH_MODEL',
    'native:get-permission-mode': 'IPC.NATIVE_GET_PERMISSION_MODE',
    'native:get-context-preferences': 'IPC.NATIVE_GET_CONTEXT_PREFERENCES',
    'native:set-context-preferences': 'IPC.NATIVE_SET_CONTEXT_PREFERENCES',
    'native:get-step-guard': 'IPC.NATIVE_GET_STEP_GUARD',
    'native:set-step-guard': 'IPC.NATIVE_SET_STEP_GUARD',
    'native:get-spend-pause': 'IPC.NATIVE_GET_SPEND_PAUSE',
    'native:set-spend-pause': 'IPC.NATIVE_SET_SPEND_PAUSE',
    'native:get-auto-check': 'IPC.NATIVE_GET_AUTO_CHECK',
    'native:set-auto-check': 'IPC.NATIVE_SET_AUTO_CHECK',
    'native:sessions-list': 'IPC.NATIVE_SESSIONS_LIST',
    'native:queue-remove': 'IPC.NATIVE_QUEUE_REMOVE',
    'native:queue-send-now': 'IPC.NATIVE_QUEUE_SEND_NOW',
    'native:compact': 'IPC.NATIVE_COMPACT',
    'native:clear': 'IPC.NATIVE_CLEAR',
    'provider:list': 'IPC.PROVIDER_LIST', 'provider:upsert': 'IPC.PROVIDER_UPSERT',
    'provider:remove': 'IPC.PROVIDER_REMOVE', 'provider:test': 'IPC.PROVIDER_TEST',
    'provider:set-key': 'IPC.PROVIDER_SET_KEY', 'provider:catalog': 'IPC.PROVIDER_CATALOG',
    'provider:services': 'IPC.PROVIDER_SERVICES', 'provider:refresh-catalog': 'IPC.PROVIDER_REFRESH_CATALOG',
  };
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));
  it('exposed in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src.includes(`'${t}'`) || src.includes(CHANNEL_TO_CONST[t]), `${t} missing from preload.ts`).toBe(true);
  });
  it('exposed in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src, `${t} missing from remote-shim.ts`).toContain(`'${t}'`);
  });
  // native:* are table entries (main/ipc/native.ts); provider:* entries live in main/ipc/provider.ts.
  it('served by the native / provider table entries', () => {
    const src = read('src', 'main', 'ipc', 'native.ts') + read('src', 'main', 'ipc', 'provider.ts');
    for (const t of NEW_TYPES) expect(src.includes(CHANNEL_TO_CONST[t]), `${t} missing from ipc/native.ts / ipc/provider.ts`).toBe(true);
    for (const t of NEW_TYPES.filter((c) => c.startsWith('provider:'))) expectTableEntry('provider', CHANNEL_TO_CONST[t].slice(4), t);
  });
  // One table entry each, so a phone is answered by the same body as a window; no leftover `case` in remote-server.
  it.each(['native:get-permission-mode', 'native:get-step-guard', 'native:set-step-guard', 'native:get-spend-pause', 'native:set-spend-pause', 'native:get-auto-check', 'native:set-auto-check', 'native:send', 'native:queue-remove', 'native:queue-send-now', 'native:sessions-list'])(
    '%s is a table entry with no leftover case in remote-server.ts', (channel) => {
      const constant = 'IPC.' + channel.toUpperCase().replace(/[:-]/g, '_');
      expect(read('src', 'main', 'ipc', 'native.ts')).toMatch(new RegExp(`name: ${constant.replace('.', '\\.')}, kind: 'handle'`));
      expect(read('src', 'main', 'remote-server.ts')).not.toContain(`case '${channel}'`);
    });
  // chip in every window and on every phone depends on receiving it.
  it('native:permission-mode push is sent by main and consumed by preload + remote-shim', () => {
    expect(bridgeSource('preload')).toContain(`NATIVE_PERMISSION_MODE: 'native:permission-mode'`);
    expect(bridgeSource('preload')).toContain('onPermissionMode:');
    const shim = bridgeSource('shim');
    expect(shim).toContain(`'native:permission-mode'`);
    expect(shim).toContain('onPermissionMode:');
    const main = read('src', 'main', 'ipc-handlers.ts');
    // One call reaches the windows and every phone (publish.ts); tests/session-publish-equivalence.test.ts pins the delivery.
    expect(main).toContain('publish(e.sessionId, IPC.NATIVE_PERMISSION_MODE, e)');
  });
});

// search:* channels (keyed Tavily/Exa WebSearch upgrades): drift breaks the Search provider settings.
describe('search:* channel parity', () => {
  const NEW_TYPES = [
    'search:list', 'search:set-key', 'search:remove-key', 'search:test',
  ];
  const CHANNEL_TO_CONST: Record<string, string> = {
    'search:list': 'IPC.SEARCH_LIST',
    'search:set-key': 'IPC.SEARCH_SET_KEY',
    'search:remove-key': 'IPC.SEARCH_REMOVE_KEY',
    'search:test': 'IPC.SEARCH_TEST',
  };
  it('exposed in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src, `${t} missing from preload.ts`).toContain(`'${t}'`);
  });
  it('exposed in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src, `${t} missing from remote-shim.ts`).toContain(`'${t}'`);
  });
  // One table entry each (main/ipc/search.ts).
  it('served by one channel-table entry each, with no hand-written copy left', () => {
    for (const t of NEW_TYPES) expectTableEntry('search', CHANNEL_TO_CONST[t].slice(4), t);
  });
});

// Custom tags and per-session notes: channels on preload and remote-shim (the phone runs the desktop backend).
describe('custom tags + notes channel parity', () => {
  const preload = bridgeSource('preload');
  const remoteShim = bridgeSource('shim');
  const channels = [
    'session:set-tag', 'session:set-note', 'session:get-meta',
    'tags:list', 'tags:create', 'tags:update', 'tags:delete',
  ];
  for (const ch of channels) {
    test(`${ch} present in preload and remote-shim`, () => {
      expect(preload).toContain(ch);
      expect(remoteShim).toContain(ch);
    });
  }
});

// Welcome back's "sessions open at last shutdown" list. Hand-written because the automatic check only compares preload
// with the contract. Desktop only: a remote host must answer as if nothing is offered, never from the real store.
describe('session:reopen-list / session:forget-reopen channel parity (Welcome back)', () => {
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));
  const preload = bridgeSource('preload');
  const remoteShim = bridgeSource('shim');
  const remoteServer = read('src', 'main', 'remote-server.ts');
  const ipcHandlers = read('src', 'main', 'ipc-handlers.ts');

  it('preload.ts declares both channel strings and exposes both methods', () => {
    expect(preload).toContain("'session:reopen-list'");
    expect(preload).toContain("'session:forget-reopen'");
    expect(preload).toMatch(/reopenList:.*ipcRenderer\.invoke\(IPC\.SESSION_REOPEN_LIST\)/s);
    expect(preload).toMatch(/forgetReopen:.*ipcRenderer\.invoke\(IPC\.SESSION_FORGET_REOPEN/s);
  });

  it('remote-shim.ts invokes both channels', () => {
    expect(remoteShim).toContain("invoke('session:reopen-list')");
    expect(remoteShim).toContain("invoke('session:forget-reopen'");
  });

  it('the channel table awaits the store\'s ready promise for both handlers', () => {
    const table = read('src', 'main', 'ipc', 'session.ts');
    expect(table).toContain('await store.ready');
    expect(ipcHandlers).not.toMatch(/ipcMain\.handle\(IPC\.SESSION_(REOPEN_LIST|FORGET_REOPEN)/);
  });

  it('remote-server.ts keeps no case for either', () => {
    expect(remoteServer).not.toContain("case 'session:reopen-list'");
    expect(remoteServer).not.toContain("case 'session:forget-reopen'");
  });

});

// Welcome back's quit warning. Hand-written, as above. Electron-only (window.claude.window): this trio must be ABSENT
// from remote-shim.ts, not answered there.
describe('window:close-request / window:answer-close / window:close-request-cancelled parity (Welcome back)', () => {
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));
  const preload = bridgeSource('preload');
  const sharedTypes = read('src', 'shared', 'backend-contract.ts');
  const ipcHandlers = read('src', 'main', 'ipc-handlers.ts');
  const main = read('src', 'main', 'main.ts');

  it('preload.ts and shared/backend-contract.ts carry byte-identical channel strings', () => {
    for (const [name, channel] of [
      ['WINDOW_CLOSE_REQUEST', 'window:close-request'],
      ['WINDOW_ANSWER_CLOSE', 'window:answer-close'],
      ['WINDOW_CLOSE_REQUEST_CANCELLED', 'window:close-request-cancelled'],
    ] as const) {
      expect(preload).toContain(`${name}: '${channel}'`);
      expect(sharedTypes).toContain(`${name}: '${channel}'`);
    }
  });

  it('preload.ts exposes the pair on window.claude.window, not a shared namespace', () => {
    expect(preload).toMatch(/onCloseRequest:.*ipcRenderer\.on\(IPC\.WINDOW_CLOSE_REQUEST/s);
    expect(preload).toMatch(/answerClose:.*ipcRenderer\.invoke\(IPC\.WINDOW_ANSWER_CLOSE/s);
    expect(preload).toMatch(/onCloseRequestCancelled:.*ipcRenderer\.on\(IPC\.WINDOW_CLOSE_REQUEST_CANCELLED/s);
  });

  it('main.ts pushes the request/cancelled pair and handles the answer', () => {
    expect(main).toContain('IPC.WINDOW_CLOSE_REQUEST');
    expect(main).toContain('IPC.WINDOW_CLOSE_REQUEST_CANCELLED');
    // The answer is a table entry (main/ipc/window.ts) reaching closeRequests through the answerClose hand-over in main.ts.
    expectTableEntry('window', 'WINDOW_ANSWER_CLOSE', 'window:answer-close');
    expect(main).toMatch(/answerClose:[^\n]*closeRequests\.answer\(/);
    expect(ipcHandlers).not.toContain('WINDOW_ANSWER_CLOSE');
  });

});

// engine:* (local llama.cpp) channel strings must match; the host side is checked by IPC.* constant.
describe('engine:* channel parity (Plan B)', () => {
  const channels = ['engine:status', 'engine:install', 'engine:restart'];
  const pushChannels = ['engine:install-progress', 'engine:status-changed'];
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('preload exposes every engine channel (request + push)', () => {
    const src = bridgeSource('preload');
    for (const ch of [...channels, ...pushChannels]) expect(src).toContain(`'${ch}'`);
  });
  it('remote-shim exposes every engine channel (request + push)', () => {
    const src = bridgeSource('shim');
    for (const ch of [...channels, ...pushChannels]) expect(src).toContain(`'${ch}'`);
  });
  it('every request-response engine channel is a table entry (main/ipc/engine.ts)', () => {
    for (const c of ['ENGINE_STATUS', 'ENGINE_INSTALL', 'ENGINE_RESTART']) expectTableEntry('engine', c, `engine:${c.slice(7).toLowerCase()}`);
  });
  // The pushes are in local-model-pushes.ts and reach every window AND every phone.
  it('the engine pushes still go to every window and every phone', () => {
    const src = read('src', 'main', 'local-model-pushes.ts');
    for (const ch of ['engine:install-progress', 'engine:status-changed']) {
      expect(src).toContain(`remoteServer?.broadcast({ type: '${ch}'`);
    }
    expect(src).toContain('send(IPC.ENGINE_INSTALL_PROGRESS, p)');
    expect(src).toContain('send(IPC.ENGINE_STATUS_CHANGED, s)');
  });
});

// models:* and engine:set-*: the host side uses IPC.* constants, never the literal strings.
describe('models:* + engine:set-* channel parity (Plan C)', () => {
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));
  const channels: Array<[string, string]> = [
    ['engine:set-backend', 'ENGINE_SET_BACKEND'],
    ['engine:set-context', 'ENGINE_SET_CONTEXT'],
    // One write for every engine-wide setting. set-context is its alias, so both stay on every surface.
    ['engine:set-config', 'ENGINE_SET_CONFIG'],
    // Faster-engine prerequisites.
    ['engine:prereqs', 'ENGINE_PREREQS'],
    // Opens a plain-shell session and types the set-up command; the shell runs on the HOST, so remote has it too.
    ['engine:run-in-terminal', 'ENGINE_RUN_IN_TERMINAL'],
    ['models:curated', 'MODELS_CURATED'],
    ['models:search', 'MODELS_SEARCH'],
    ['models:quants', 'MODELS_QUANTS'],
    ['models:download', 'MODELS_DOWNLOAD'],
    ['models:download-cancel', 'MODELS_DOWNLOAD_CANCEL'],
    ['models:delete', 'MODELS_DELETE'],
    ['models:installed', 'MODELS_INSTALLED'],
    // Resumes an interrupted download from its manifest.
    ['models:resume', 'MODELS_RESUME'],
    // Per-model settings and vision: they read and write the HOST's config, so a phone gets a fast "desktop only".
    ['models:settings', 'MODELS_SETTINGS'],
    ['models:set-settings', 'MODELS_SET_SETTINGS'],
    ['models:add-vision', 'MODELS_ADD_VISION'],
    ['models:folders', 'MODELS_FOLDERS'],
    ['models:add-folder', 'MODELS_ADD_FOLDER'],
    ['models:remove-folder', 'MODELS_REMOVE_FOLDER'],
    ['models:set-download-folder', 'MODELS_SET_DOWNLOAD_FOLDER'],
    ['endpoints:detect', 'ENDPOINTS_DETECT'],
  ];
  const pushChannels = ['models:download-progress'];

  // Name declared AND constant used: a declared but unwired constant is a channel the renderer cannot call.
  it('preload declares AND wires every request-response channel', () => {
    const src = bridgeSource('preload');
    for (const [ch, konst] of channels) {
      expect(src).toContain(`'${ch}'`);
      expect(src).toContain(`IPC.${konst}`);
    }
    for (const ch of pushChannels) expect(src).toContain(`'${ch}'`);
  });
  // Match `invoke('name'`: the bare name also appears in lists such as REJECT_ON_NOT_OK.
  it('remote-shim invokes every request-response channel', () => {
    const src = bridgeSource('shim');
    for (const [ch] of channels) expect(src).toContain(`invoke('${ch}'`);
    for (const ch of pushChannels) expect(src).toContain(`'${ch}'`);
  });
  // "Registered" means a table entry with a `name: IPC.X,` line (a comment naming the constant does not count), no
  // leftover ipcMain.handle and no leftover remote-server case.
  it('every request-response channel is a table entry with no hand-written copy left', () => {
    for (const [ch, konst] of channels) {
      expectTableEntry(ch.startsWith('engine:') ? 'engine' : ch.startsWith('endpoints:') ? 'provider' : 'models', konst, ch);
    }
  });
  it('the download progress push still goes to every window and every phone', () => {
    const src = read('src', 'main', 'local-model-pushes.ts');
    expect(src).toContain('send(IPC.MODELS_DOWNLOAD_PROGRESS, p)');
    expect(src).toContain("remoteServer?.broadcast({ type: 'models:download-progress'");
  });
  // A dropped SECOND argument saves an empty patch and reports success, so the call shape is pinned.
  it('preload forwards every argument of the two-argument channels', () => {
    const src = bridgeSource('preload');
    // One object per call since one-core R2 (same keys the phone shim sends).
    expect(src).toContain('ipcRenderer.invoke(IPC.MODELS_SET_SETTINGS, { modelId, patch })');
    expect(src).toContain('ipcRenderer.invoke(IPC.MODELS_DOWNLOAD, { repo, quant })');
  });

  // A phone is answered by the table entry (no desktopOnly, no remoteAllowed:false) unless listed here on purpose.
  it('a phone is served every request-response channel by the table', async () => {
    const { findChannel } = await import('../src/main/ipc/channel-table');
    // Card #333: choosing a folder needs the computer's own chooser, so a phone is refused on purpose (it still
    // reads the list through models:folders). Listed here so a NEW refusal has to be decided, not slip in.
    const refusedOnPurpose = new Set(['models:add-folder', 'models:remove-folder', 'models:set-download-folder']);
    const notServed = channels.map(([ch]) => ch).filter((ch) => {
      const def = findChannel(ch);
      return !def || def.desktopOnly || (def.remoteAllowed === false && !refusedOnPurpose.has(ch));
    });
    expect(notServed).toEqual([]);
    // WHY 120 s: the first import of the whole channel table is slow on a loaded machine (timed out at 30 s under load).
  }, 120_000);
});


// Model memory lifecycle: per-model residency push, memory guard and [Reload Model].
describe('model memory lifecycle channel parity', () => {
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));
  const invokeChannels: Array<[string, string]> = [
    ['engine:models', 'ENGINE_MODELS'],
    ['models:memory-check', 'MODELS_MEMORY_CHECK'],
    ['models:load', 'MODELS_LOAD'],
  ];
  const pushChannels = ['native:model-state'];

  it('preload exposes every channel (request + push)', () => {
    const src = bridgeSource('preload');
    for (const [ch] of invokeChannels) expect(src).toContain(`'${ch}'`);
    for (const ch of pushChannels) expect(src).toContain(`'${ch}'`);
  });
  it('remote-shim exposes every channel (request + push)', () => {
    const src = bridgeSource('shim');
    for (const [ch] of invokeChannels) expect(src).toContain(`'${ch}'`);
    for (const ch of pushChannels) expect(src).toContain(`'${ch}'`);
  });
  it('every request-response channel is a table entry (main/ipc/engine.ts, models.ts)', () => {
    for (const [ch, konst] of invokeChannels) expectTableEntry(ch.startsWith('engine:') ? 'engine' : 'models', konst, ch);
  });
  it('the model-state push still reaches every window and every phone', () => {
    const src = read('src', 'main', 'local-model-pushes.ts');
    // One publish reaches the windows and every phone (publish.ts); the equivalence test pins what each receives.
    expect(src).toContain('publish(sessionId, IPC.NATIVE_MODEL_STATE, full)');
  });
});

describe('git:* IPC parity (git surface)', () => {
  const preload = bridgeSource('preload');
  const shim = bridgeSource('shim');

  const channels = ['git:file-status', 'git:file-review', 'git:commit-file-diff', 'git:stage', 'git:unstage', 'git:commit', 'git:discard', 'git:watch', 'git:unwatch'];

  for (const ch of channels) {
    // One table entry each (main/ipc/git.ts), refused to a phone.
    it(`${ch} present in preload + remote-shim, and served by one channel-table entry`, () => {
      expect(preload).toContain(`'${ch}'`);
      expect(shim).toContain(`'${ch}'`);
      expectTableEntry('git', konstOf(ch), ch);
    });
  }

  it('git:changed push channel present in preload + remote-shim', () => {
    expect(preload).toContain(`'git:changed'`);
    expect(shim).toContain(`'git:changed'`);
  });
});

// Office: desktop only. Every channel is in preload, remote-shim (refused, not "not a function") and main.
describe('office:* channel parity', () => {
  const preload = bridgeSource('preload');
  const shim = bridgeSource('shim');
  const handlers = readSourceFile(path.join(__dirname, '../src/main/office/office-ipc.ts'));
  const unsupported = readSourceFile(path.join(__dirname, '../src/renderer/remote-unsupported.ts'));

  const channels = [
    'office:status', 'office:create', 'office:pick', 'office:open',
    'office:invoke', 'office:close', 'office:versions', 'office:restore', 'office:save-copy',
    'office:rename', 'office:duplicate', 'office:forget-recent',
    // main → renderer push after a restore (desktop sends it; the other hosts never do).
    'office:changed',
  ];

  for (const ch of channels) {
    it(`${ch} is carried by preload, remote-shim and the main-process handlers`, () => {
      expect(preload).toContain(`'${ch}'`);
      expect(shim).toContain(`'${ch}'`);
      expect(handlers).toContain(`'${ch}'`);
    });
  }

  it('a refused office call is named Office, not by its channel id', () => {
    expect(unsupported).toContain(`'office:'`);
  });

  // The quit prompt for unsaved files (main/unsaved-quit.ts): a main→renderer push and its
  // replies, desktop only. The remote client and the phone have no quit of their own to hold.
  it('the unsaved-files quit prompt is carried by preload and main, and by no other host', () => {
    const gate = readSourceFile(path.join(__dirname, '../src/main/unsaved-quit.ts'));
    for (const ch of ['office:unsaved-prompt', 'office:proceed', 'office:other-unsaved', 'office:dismiss']) {
      expect(preload).toContain(`'${ch}'`);
      expect(gate).toContain(`'${ch}'`);
      expect(shim).not.toContain(`'${ch}'`);
    }
  });

  // A closing window asks its editors to journal their newest edits (and start saving any unsaved
  // ones) before it goes: main asks, the window answers. Desktop only, like the quit prompt.
  it('the journal-before-close handshake is carried by preload and main, and by no other host', () => {
    const sync = readSourceFile(path.join(__dirname, '../src/main/office/office-journal-sync.ts'));
    for (const ch of ['office:journal-request', 'office:journal-done']) {
      expect(preload).toContain(`'${ch}'`);
      expect(sync).toContain(`'${ch}'`);
      expect(shim).not.toContain(`'${ch}'`);
    }
  });

  // Comments on an open document go through its editor: main asks the window, the window answers
  // and says when a comment changed. Like the quit prompt, desktop only — the remote
  // client and the phone have no Office editors to ask.
  it('the live-comments handshake is carried by preload, main and the phone bridge', () => {
    const comments = readSourceFile(path.join(__dirname, '../src/main/office/office-comments.ts'));
    for (const ch of ['office:comments-request', 'office:comments-answer', 'office:comments-changed']) {
      expect(preload).toContain(`'${ch}'`);
      expect(comments).toContain(`'${ch}'`);
      expect(shim).toContain(`'${ch}'`);
    }
  });

});

// docComments:* IPC parity.
describe('docComments:* IPC parity', () => {
  const preload = bridgeSource('preload');
  const shim = bridgeSource('shim');
  const handlers = readSourceFile(path.join(__dirname, '../src/main/ipc-handlers.ts'));
  const server = readSourceFile(path.join(__dirname, '../src/main/remote-server.ts'));

  const channels: Array<[string, string]> = [
    ['docComments:list', 'IPC.DOC_COMMENTS_LIST'],
    ['docComments:add', 'IPC.DOC_COMMENTS_ADD'],
    ['docComments:reply', 'IPC.DOC_COMMENTS_REPLY'],
    ['docComments:resolve', 'IPC.DOC_COMMENTS_RESOLVE'],
    ['docComments:reopen', 'IPC.DOC_COMMENTS_REOPEN'],
    ['docComments:move', 'IPC.DOC_COMMENTS_MOVE'],
    // Edit and delete.
    ['docComments:edit', 'IPC.DOC_COMMENTS_EDIT'],
    ['docComments:edit-reply', 'IPC.DOC_COMMENTS_EDIT_REPLY'],
    ['docComments:delete', 'IPC.DOC_COMMENTS_DELETE'],
    ['docComments:delete-reply', 'IPC.DOC_COMMENTS_DELETE_REPLY'],
    ['docComments:watch', 'IPC.DOC_COMMENTS_WATCH'],
    ['docComments:unwatch', 'IPC.DOC_COMMENTS_UNWATCH'],
  ];

  for (const [ch, constant] of channels) {
    it(`${ch} present in preload + remote-shim`, () => {
      expect(preload).toContain(`'${ch}'`);
      expect(shim).toContain(`'${ch}'`);
    });
    it(`${ch} is served by one channel-table entry, with no hand-written copy left`, () => {
      // main/ipc/doc-comments.ts holds one entry per channel; doc-comments/ipc-handlers.ts keeps only the change push.
      const entries = readSourceFile(path.join(__dirname, '..', 'src', 'main', 'ipc', 'doc-comments.ts'));
      expect(entries, `${ch}: no entry in ipc/doc-comments.ts`).toContain(`name: ${constant}`);
      expect(readSourceFile(path.join(__dirname, '..', 'src', 'main', 'doc-comments', 'ipc-handlers.ts'))).not.toContain('ipcMain');
      expect(server).not.toContain(`case '${ch}':`);
    });
  }

  it('docComments:changed push channel present in preload + remote-shim', () => {
    expect(preload).toContain(`'docComments:changed'`);
    expect(shim).toContain(`'docComments:changed'`);
  });

  it('docComments:watch/:unwatch are registered in remote-shim.ts REJECT_ON_NOT_OK (review 1, F10)', () => {
    // A failed watch must reject, never read as "subscribed, no changes"; the full list is pinned in
    // remote-shim-refusals.test.ts.
    const block = shim.match(/REJECT_ON_NOT_OK[\s\S]*?\]\);/);
    expect(block, 'REJECT_ON_NOT_OK block not found').toBeTruthy();
    expect(block![0]).toContain(`'docComments:watch'`);
    expect(block![0]).toContain(`'docComments:unwatch'`);
  });

  it('the document-comment change push is wired into registerIpcHandlers', () => {
    expect(handlers).toContain('wireDocCommentsPush(');
  });

});

// native:* channel parity: without it a channel missing from remote-shim.ts passes silently and the command dies on
// the remote web client.
describe('native:* channel parity', () => {
  const NATIVE_CHANNELS = [
    'native:send',
    'native:queue-remove',
    'native:interrupt',
    'native:compact',
    'native:clear',
    'native:invoke-skill',
    'native:set-binding',
    'native:switch-model',
    'native:set-permission-mode',
    'native:get-permission-mode',
    'native:sessions-list',
    'native:kill-shell',
    // admin-password design §2.5: the password card's Confirm button.
    'native:submit-admin-password',
    // The on-demand read of one file's text. The session-context PUSH is pinned separately: it has no request arm.
    'native:session-context-text',
  ];

  it('every native:* channel is declared in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NATIVE_CHANNELS) expect(src, t).toContain(`'${t}'`);
  });

  it('every native:* channel is referenced in remote-shim.ts', () => {
    // The remote web client is in scope for every milestone (program §9 (c)).
    const src = bridgeSource('shim');
    for (const t of NATIVE_CHANNELS) expect(src, t).toContain(`'${t}'`);
  });

});

// Permissions management channels.
describe('permissions:* channel parity', () => {
  const NEW_TYPES = ['permissions:list', 'permissions:remove', 'permissions:remove-project'];
  const CHANNEL_TO_CONST: Record<string, string> = {
    'permissions:list': 'IPC.PERMISSIONS_LIST',
    'permissions:remove': 'IPC.PERMISSIONS_REMOVE',
    'permissions:remove-project': 'IPC.PERMISSIONS_REMOVE_PROJECT',
  };
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));
  it('exposed in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src, `${t} missing from preload.ts`).toContain(`'${t}'`);
  });
  it('exposed in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src, `${t} missing from remote-shim.ts`).toContain(`'${t}'`);
  });
  // One table entry each (main/ipc/permissions.ts).
  it('served by one channel-table entry each, with no leftover case in remote-server.ts', () => {
    const table = read('src', 'main', 'ipc', 'permissions.ts');
    const host = read('src', 'main', 'remote-server.ts');
    for (const t of NEW_TYPES) {
      expect(table, `${t} missing from ipc/permissions.ts`).toContain(CHANNEL_TO_CONST[t]);
      expect(host, `${t} still has a case in remote-server.ts`).not.toContain(`case '${t}'`);
    }
  });
});

// Specialists roster/tier/card-action channels: drift breaks the pickers or a card's steer/stop button on remote.
describe('specialists:* channel parity', () => {
  const NEW_TYPES = [
    'specialists:list',
    'specialists:delegated-get',
    'specialists:delegated-set',
    'specialists:steer',
    'specialists:interrupt',
    'specialists:read',
    'specialists:save',
    'specialists:delete',
  ];
  const CHANNEL_TO_CONST: Record<string, string> = {
    'specialists:list': 'IPC.SPECIALISTS_LIST',
    'specialists:delegated-get': 'IPC.SPECIALISTS_DELEGATED_GET',
    'specialists:delegated-set': 'IPC.SPECIALISTS_DELEGATED_SET',
    'specialists:steer': 'IPC.SPECIALISTS_STEER',
    'specialists:interrupt': 'IPC.SPECIALISTS_INTERRUPT',
    'specialists:read': 'IPC.SPECIALISTS_READ',
    'specialists:save': 'IPC.SPECIALISTS_SAVE',
    'specialists:delete': 'IPC.SPECIALISTS_DELETE',
  };
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));
  it('exposed in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src, `${t} missing from preload.ts`).toContain(`'${t}'`);
  });
  it('exposed in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src, `${t} missing from remote-shim.ts`).toContain(`'${t}'`);
  });
  // One table entry each (main/ipc/specialists.ts).
  it('served by one channel-table entry each, with no leftover case in remote-server.ts', () => {
    const table = read('src', 'main', 'ipc', 'specialists.ts');
    const host = read('src', 'main', 'remote-server.ts');
    for (const t of NEW_TYPES) {
      expect(table, `${t} missing from ipc/specialists.ts`).toContain(CHANNEL_TO_CONST[t]);
      expect(host, `${t} still has a case in remote-server.ts`).not.toContain(`case '${t}'`);
    }
  });
  // specialists:event is a PUSH: no handler or remote case, but it must be on both client surfaces.
  it('specialists:event push channel present in preload + remote-shim only', () => {
    const preload = bridgeSource('preload');
    const shim = bridgeSource('shim');
    expect(preload).toContain(`'specialists:event'`);
    expect(shim).toContain(`'specialists:event'`);
    // Never a request stub: unlike the five channels above, this is push-only
  });
});

// fs:read-head, the composer attachment card's preview read: missing it turns every preview into the glyph.
describe('fs:* channel parity', () => {
  const NEW_TYPES = ['fs:read-head'];
  it('exposed in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src, `${t} missing from preload.ts`).toContain(`'${t}'`);
  });
  it('exposed in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src, `${t} missing from remote-shim.ts`).toContain(`'${t}'`);
  });
  // One table entry (main/ipc/files.ts), served to windows and phones.
  it('served by one channel-table entry, with no hand-written copy left', () => {
    for (const t of NEW_TYPES) expectTableEntry('files', konstOf(t), t);
  });
});

// Marketplace feedback channels: no remote-server.ts case (nor has marketplace:rate), so a remote browser cannot rate
// or vote. This pins the status quo.
describe('marketplace feedback channel parity', () => {
  // Three channels, not two: reading your OWN vote is an authed GET, so it
  // cannot be a direct renderer fetch the way the public comment list is —
  // the sign-in token lives in the main process.
  const NEW_TYPES = ['marketplace:thumb', 'marketplace:thumb:get', 'marketplace:comment'];
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('exposed in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of NEW_TYPES) expect(src, `${t} missing from preload.ts`).toContain(`'${t}'`);
  });
  it('exposed in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) expect(src, `${t} missing from remote-shim.ts`).toContain(`'${t}'`);
  });
  // The handlers are table entries (main/ipc/marketplace.ts).
  it('a channel-table entry in main/ipc/marketplace.ts', () => {
    const src = read('src', 'main', 'ipc', 'marketplace.ts');
    const consts: Record<string, string> = { 'marketplace:thumb': 'IPC.MARKETPLACE_THUMB,', 'marketplace:thumb:get': 'IPC.MARKETPLACE_THUMB_GET,', 'marketplace:comment': 'IPC.MARKETPLACE_COMMENT,' };
    for (const t of NEW_TYPES) expect(src, `${t} has no channel-table entry`).toContain(`name: ${consts[t]}`);
  });
  it('the thumb handlers forward the TOTALS, not just the vote', () => {
    // Both thumbs routes must return the totals too: dropping them type-checks and passes mocked component tests, but
    // shows a lit thumb beside "No votes yet" on reopen.
    const src = read('src', 'main', 'ipc', 'marketplace.ts');
    // The one helper both handlers answer through must carry both totals...
    const helper = src.slice(src.indexOf('const thumbs ='), src.indexOf('export const marketplaceChannels'));
    expect(helper, 'the thumbs helper must forward thumbs_up').toContain('thumbs_up');
    expect(helper, 'the thumbs helper must forward thumbs_down').toContain('thumbs_down');
    // ...and each handler must answer THROUGH it.
    for (const ch of ['IPC.MARKETPLACE_THUMB,', 'IPC.MARKETPLACE_THUMB_GET,']) {
      const start = src.indexOf(`name: ${ch}`);
      expect(start, `${ch} handler not found`).toBeGreaterThan(-1);
      expect(src.slice(start, start + 400), `${ch} must answer through thumbs()`).toContain('thumbs(');
    }
  });

  it('the shim sends an OBJECT payload for every one, never a bare id', () => {
    // The payload must be an object (literal, or the `input` variable): Android reads payload.optString("plugin_id"),
    // so a bare string silently does nothing.
    const src = bridgeSource('shim');
    for (const t of NEW_TYPES) {
      const call = src.match(new RegExp(`invoke\\('${t}',\\s*([^)]*)\\)`));
      expect(call, `no invoke('${t}', ...) found in remote-shim.ts`).toBeTruthy();
      const arg = call![1]!.trim();
      expect(
        arg.startsWith('{') || arg === 'input',
        `invoke('${t}') must pass an object literal or \`input\`, got: ${arg}`,
      ).toBe(true);
    }
  });
});

// Arcade score channels: a missing one degrades to "no board", which looks like having no friends. The main-process
// surface is arcade-handlers.ts, since every call needs the account token.
describe('arcade:* channel parity', () => {
  const TYPES = ['arcade:status', 'arcade:leaderboard', 'arcade:submit-score', 'arcade:records', 'arcade:room-ticket'];
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('exposed in preload.ts', () => {
    const src = bridgeSource('preload');
    for (const t of TYPES) expect(src, `${t} missing from preload.ts`).toContain(`'${t}'`);
  });

  it('exposed in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of TYPES) expect(src, `${t} missing from remote-shim.ts`).toContain(`'${t}'`);
  });

  it('served by one channel-table entry each (main/ipc/game.ts), with no hand-written copy left', () => {
    // Both doors run the table entries.
    for (const t of TYPES) {
      expectTableEntry('game', konstOf(t), t);
      expect(read('src', 'main', 'arcade-handlers.ts'), `${t} is still registered by hand in arcade-handlers.ts`).not.toContain(`"${t}"`);
    }
  });

  it('the shim sends an OBJECT payload, never bare positional args', () => {
    const src = bridgeSource('shim');
    for (const t of TYPES) {
      const call = src.match(new RegExp(`invoke\\('${t}'(,\\s*([^)]*))?\\)`));
      expect(call, `no invoke('${t}', ...) found in remote-shim.ts`).toBeTruthy();
      const arg = (call![2] ?? '').trim();
      expect(arg === '' || arg.startsWith('{'),
        `invoke('${t}') must pass an object literal or nothing, got: ${arg}`).toBe(true);
    }
  });
});

// The Linux/KDE buddy helper channels: three surfaces on purpose. The buddy is desktop-Electron only, with no Android
// or remote-server entry.
describe('buddy:* helper channel parity', () => {
  const TYPES = ['buddy:helper-status', 'buddy:install-helper', 'buddy:remove-helper'];
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('declared in the shared/backend-contract.ts channel map', () => {
    const src = read('src', 'shared', 'backend-contract.ts');
    for (const t of TYPES) expect(src, `${t} missing from shared/backend-contract.ts`).toContain(`'${t}'`);
  });

  it("declared in preload.ts's duplicate of that map", () => {
    const src = bridgeSource('preload');
    for (const t of TYPES) expect(src, `${t} missing from preload.ts`).toContain(`'${t}'`);
  });

  it('served by one channel-table entry each (main/ipc/buddy.ts)', () => {
    // Asserted through the constant: the entries import the map, not literal names.
    for (const [name, channel] of [['BUDDY_HELPER_STATUS', 'buddy:helper-status'], ['BUDDY_INSTALL_HELPER', 'buddy:install-helper'], ['BUDDY_REMOVE_HELPER', 'buddy:remove-helper']]) {
      expectTableEntry('buddy', name, channel);
    }
  });

  it('exposed on the buddy API preload hands the renderer', () => {
    const src = bridgeSource('preload');
    for (const m of ['helperStatus', 'installHelper', 'removeHelper']) {
      expect(src, `buddy.${m} is not exposed by preload.ts`).toContain(`${m}: (`);
    }
  });

  it('answered by remote-shim.ts, so a remote browser cannot fall through', () => {
    const src = bridgeSource('shim');
    // The shim answers these locally instead of sending them over the wire, so
    // it never names the channel — the methods are what must exist.
    for (const m of ['helperStatus', 'installHelper', 'removeHelper']) {
      expect(src, `buddy.${m} is missing from remote-shim.ts`).toContain(`${m}: `);
    }
  });

  it('has NO remote-server arm, deliberately', () => {
    // Pinned so the omission stays a decision. If the buddy ever grows an
    // and changing it is the prompt to add all three channels there properly.
    const remoteServer = read('src', 'main', 'remote-server.ts');
    for (const t of TYPES) {
      expect(remoteServer, `${t} appeared in remote-server.ts — update this block`).not.toContain(`'${t}'`);
    }
    // premise of the paragraph above. `buddy:show` predates this feature.
  });
});

// ── Voice prompting ──────────────────────────────────────────────────────────
// Voice differs by surface on purpose: preload and main have every channel; the phone's remote-shim omits the two
// desktop-only ones. A remote BROWSER tab gets no voice at all (remote-shim-voice-gate.test.ts).
describe('voice:* channel parity', () => {
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));
  const preload = bridgeSource('preload');
  const shim = bridgeSource('shim');
  const handlers = read('src', 'main', 'voice', 'voice-handlers.ts');

  /** The five calls every surface that has a microphone can answer. */
  const SHARED = ['voice:status', 'voice:download', 'voice:start', 'voice:stop', 'voice:cancel'];
  /** Desktop-only: the phone's own recogniser owns the microphone (voice:audio)
   *  and the Activity's permission launcher owns the permission question
   *  (voice:mic-access). */
  const DESKTOP_ONLY = ['voice:audio', 'voice:mic-access'];
  const PUSH = 'voice:event';

  it('preload.ts declares every voice channel', () => {
    for (const t of [...SHARED, ...DESKTOP_ONLY, PUSH]) {
      expect(preload, `${t} missing from preload.ts`).toContain(`'${t}'`);
    }
  });

  it('every voice channel is a channel-table entry (main/ipc/voice.ts), and the handlers file only sends the push', () => {
    // Match the table entry, not a string. mic-access is a `handle`; the audio stream is an `on` on purpose.
    for (const t of [...SHARED, 'voice:mic-access']) expectTableEntry('voice', konstOf(t), t);
    const entries = read('src', 'main', 'ipc', 'voice.ts');
    expect(entries).toMatch(/name: IPC\.VOICE_AUDIO, kind: 'on'/);
    expect(handlers).not.toContain('ipcMain');
    // The push has no handler at all — it is sent TO the window.
    expect(handlers).toMatch(/const EVENT_CHANNEL = 'voice:event'/);
    expect(handlers).toMatch(/send\(EVENT_CHANNEL/);
  });

  it('remote-shim.ts carries the five shared channels and the push event', () => {
    for (const t of [...SHARED, PUSH]) {
      expect(shim, `${t} missing from remote-shim.ts`).toContain(`'${t}'`);
    }
  });

  // ── The two named exceptions to the parity rule ────────────────────────────
  // Members on the closed list in .claude/rules/ipc-bridge.md: adding them to the shim "for symmetry" makes a phone
  // fight its own recogniser for the mic. Scoped to the shim's `voice` block, so a vanished namespace cannot pass;
  // the brace scan needs it to stay a plain `voice: {`, never a conditional spread.
  const shimVoiceBlock = (() => {
    const start = shim.search(/^ {4}voice: \{/m);
    if (start < 0) return null;
    const end = shim.indexOf('\n    },', start);
    return end < 0 ? shim.slice(start) : shim.slice(start, end);
  })();

  it("remote-shim's voice namespace is findable at the indentation the scans assume", () => {
    expect(shimVoiceBlock).not.toBeNull();
    for (const m of ['status', 'download', 'start', 'stop', 'cancel', 'onEvent']) {
      expect(shimVoiceBlock!, `voice.${m} missing from remote-shim.ts`)
        .toMatch(new RegExp(`^ {6}${m}\\s*[:(]`, 'm'));
    }
  });

  it('EXCEPTION: sendAudio is desktop-only — the phone\'s recogniser owns the microphone', () => {
    expect(preload, 'sendAudio must exist on the desktop').toContain('sendAudio');
    expect(shimVoiceBlock!, 'sendAudio must NOT be on the Android shim').not.toContain('sendAudio');
    expect(shim, 'voice:audio must never be sent over the bridge').not.toContain("'voice:audio'");
  });

  it("EXCEPTION: micAccess is desktop-only — the Activity's launcher owns that question", () => {
    expect(preload, 'micAccess must exist on the desktop').toContain('micAccess');
    expect(shimVoiceBlock!, 'micAccess must NOT be on the Android shim').not.toContain('micAccess');
    expect(shim, 'voice:mic-access must never be sent over the bridge').not.toContain("'voice:mic-access'");
  });
});

// Sign in with ChatGPT and OpenRouter: tokens and the 127.0.0.1 listener live in the DESKTOP main process, so a phone
// is refused fast instead of hanging.
describe('openrouter:* sign-in channel parity', () => {
  const CONSTS: Record<string, string> = {
    'openrouter:sign-in-status': 'OPENROUTER_SIGN_IN_STATUS',
    'openrouter:sign-in': 'OPENROUTER_SIGN_IN',
    'openrouter:cancel-sign-in': 'OPENROUTER_CANCEL_SIGN_IN',
  };
  const TYPES = Object.keys(CONSTS);
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('exposed in preload.ts and actually invoked there', () => {
    const src = bridgeSource('preload');
    for (const t of TYPES) {
      expect(src, t + ' missing from preload.ts').toContain("'" + t + "'");
      expect(src, t + ' is only in the constants table').toContain('ipcRenderer.invoke(IPC.' + CONSTS[t] + ')');
    }
  });

  it('registered in ipc-handlers.ts through the shared constants', () => {
    const types = read('src', 'shared', 'backend-contract.ts');
    const handlers = read('src', 'main', 'ipc-handlers.ts');
    for (const t of TYPES) {
      expect(types).toContain(`${CONSTS[t]}: '${t}'`);
      expect(handlers).not.toContain(`ipcMain.handle(IPC.${CONSTS[t]}`);
      expectTableEntry('openrouter', CONSTS[t], t);
    }
  });

  // A phone is answered by the table entry; sign-in is its policy refusal (`false`).
  it('exposed in remote-shim.ts and answered by the table (sign-in refused to a phone with false)', () => {
    const shim = bridgeSource('shim');
    const entries = read('src', 'main', 'ipc', 'openrouter.ts');
    for (const t of TYPES) expect(shim, `${t} missing from remote-shim.ts`).toContain(`invoke('${t}')`);
    expect(entries).toMatch(/name: IPC\.OPENROUTER_SIGN_IN, kind: 'handle', remoteAllowed: false, refusal: \{ kind: 'reply', payload: false \}/);
  });

  it('supported is set on every surface: on in preload and the workbench, off over remote', () => {
    expect(bridgeSource('preload')).toMatch(/openrouter:\s*\{\s*supported: process\.env\.YOUCODED_NATIVE !== '0'/);
    expect(read('src', 'renderer', 'dev', 'workbench', 'mock', 'accounts.ts')).toMatch(/const openrouter = \{[\s\S]*?supported: true,/);
    expect(bridgeSource('shim')).toMatch(/openrouter:\s*\{\s*supported: false,/);
  });
});

describe('antigravity:* channel parity', () => {
  const CONSTS: Record<string, string> = {
    'antigravity:status': 'ANTIGRAVITY_STATUS', 'antigravity:sign-in': 'ANTIGRAVITY_SIGN_IN',
    'antigravity:cancel-sign-in': 'ANTIGRAVITY_CANCEL_SIGN_IN', 'antigravity:sign-out': 'ANTIGRAVITY_SIGN_OUT', 'antigravity:install': 'ANTIGRAVITY_INSTALL',
    'antigravity:plugin-status': 'ANTIGRAVITY_PLUGIN_STATUS', 'antigravity:plugin-install': 'ANTIGRAVITY_PLUGIN_INSTALL',
    'antigravity:plugin-remove': 'ANTIGRAVITY_PLUGIN_REMOVE',
  };
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));
  it('is invoked by preload and the remote shim, and registered by the table', () => {
    for (const [type, name] of Object.entries(CONSTS)) {
      expect(bridgeSource('preload'), type).toContain(`ipcRenderer.invoke(IPC.${name}`);
      expect(bridgeSource('shim'), type).toContain(`invoke('${type}'`);
      expectTableEntry('antigravity', name, type);
    }
  });
  // The Google page opens and installing runs on the host, so a visiting phone may only READ the status.
  it('a visiting phone or browser may read the status and is refused every other one', () => {
    const src = read('src', 'main', 'ipc', 'antigravity.ts');
    expect(src.match(/desktopOnly: true, refusal: \{ kind: 'reply'/g)).toHaveLength(7);
    expect(src).toMatch(/name: IPC\.ANTIGRAVITY_STATUS, kind: 'handle',(?! desktopOnly)/);
  });
});

describe('chatgpt:* channel parity', () => {
  const TYPES = ['chatgpt:status', 'chatgpt:sign-in', 'chatgpt:cancel-sign-in', 'chatgpt:sign-out'];
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  // Assert the invoke through the constant: a bare `toContain("'chatgpt:status'")` is satisfied by the constants table
  // alone, even with the exposed methods deleted.
  it('exposed in preload.ts', () => {
    const src = bridgeSource('preload');
    const CONSTS: Record<string, string> = {
      'chatgpt:status': 'CHATGPT_STATUS',
      'chatgpt:sign-in': 'CHATGPT_SIGN_IN',
      'chatgpt:cancel-sign-in': 'CHATGPT_CANCEL_SIGN_IN',
      'chatgpt:sign-out': 'CHATGPT_SIGN_OUT',
    };
    for (const t of TYPES) {
      expect(src, t + ' missing from preload.ts').toContain("'" + t + "'");
      expect(src, t + ' is only in the constants table -- preload never invokes it')
        .toContain('ipcRenderer.invoke(IPC.' + CONSTS[t] + ')');
    }
  });

  it('exposed in remote-shim.ts', () => {
    const src = bridgeSource('shim');
    for (const t of TYPES) expect(src, `${t} missing from remote-shim.ts`).toContain(`'${t}'`);
  });

  it('registered in ipc-handlers.ts (through the IPC constants)', () => {
    // The handlers use IPC.CHATGPT_* rather than string literals, so assert
    // the constant exists in shared/backend-contract.ts AND the handler references it.
    const types = read('src', 'shared', 'backend-contract.ts');
    const handlers = read('src', 'main', 'ipc-handlers.ts');
    const constants: Record<string, string> = {
      'chatgpt:status': 'CHATGPT_STATUS',
      'chatgpt:sign-in': 'CHATGPT_SIGN_IN',
      'chatgpt:cancel-sign-in': 'CHATGPT_CANCEL_SIGN_IN',
      'chatgpt:sign-out': 'CHATGPT_SIGN_OUT',
    };
    for (const t of TYPES) {
      expect(types, `${t} missing from shared/backend-contract.ts IPC`).toContain(`${constants[t]}: '${t}'`);
      expect(handlers, `IPC.${constants[t]} is still hand-registered in ipc-handlers.ts`).not.toContain(`ipcMain.handle(IPC.${constants[t]}`);
      expectTableEntry('chatgpt', constants[t], t);
    }
  });

  // Sign-in needs the computer's browser tab and 127.0.0.1:1455 listener.
  it('a phone is refused sign-in with false, by the entry', () => {
    expect(read('src', 'main', 'ipc', 'chatgpt.ts')).toMatch(/name: IPC\.CHATGPT_SIGN_IN, kind: 'handle', remoteAllowed: false, refusal: \{ kind: 'reply', payload: false \}/);
  });

  it('the preload flag and the mock/remote flags exist, so the renderer gate (=== true) is honest everywhere', () => {
    // `supported` is read as `=== true`, so every surface must SET it, or the card is hidden.
    expect(bridgeSource('preload')).toMatch(/chatgpt:\s*\{\s*supported: process\.env\.YOUCODED_CHATGPT !== '0'/);
    expect(read('src', 'renderer', 'dev', 'workbench', 'mock', 'accounts.ts')).toMatch(/const chatgpt = \{[\s\S]*?supported: true,/);
    // WHY: visibility follows the host's account capability now; local Android
    // sign-in and remote read-only visibility are exercised in remote-shim-connection.
    expect(bridgeSource('shim')).toMatch(/chatgpt:\s*\{\s*get supported\(\): boolean \{ return .*capabilities\?\.chatgptAccount === true;/);
  });

  it('the shim sends an OBJECT payload or nothing, never bare positional args', () => {
    const src = bridgeSource('shim');
    for (const t of TYPES) {
      const call = src.match(new RegExp(`invoke\\('${t}'(,\\s*([^)]*))?\\)`));
      expect(call, `no invoke('${t}', ...) found in remote-shim.ts`).toBeTruthy();
      const arg = (call![2] ?? '').trim();
      expect(arg === '' || arg.startsWith('{'),
        `invoke('${t}') must pass an object literal or nothing, got: ${arg}`).toBe(true);
    }
  });
});

// Claude Code's LIVE sign-in status: the phone has its own login to report, so it needs a real answer, not a stub.
describe('claude-code:status channel parity', () => {
  const T = 'claude-code:status';
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('exposed in preload.ts, through the constant (not just the constants table)', () => {
    const src = bridgeSource('preload');
    expect(src, `${T} missing from preload.ts`).toContain(`'${T}'`);
    expect(src, 'preload never invokes CLAUDE_CODE_STATUS — the namespace would be a dead object')
      .toContain('ipcRenderer.invoke(IPC.CLAUDE_CODE_STATUS');
  });

  it('exposed in remote-shim.ts', () => {
    expect(bridgeSource('shim'), `${T} missing from remote-shim.ts`).toContain(`'${T}'`);
  });

  it('registered in ipc-handlers.ts (through the IPC constant)', () => {
    expect(read('src', 'shared', 'backend-contract.ts')).toContain(`CLAUDE_CODE_STATUS: '${T}'`);
    expectTableEntry('claude-code', 'CLAUDE_CODE_STATUS', T);
  });

  it('the workbench mock answers it, so no review shot greys out its own models', () => {
    expect(read('src', 'renderer', 'dev', 'workbench', 'mock', 'accounts.ts'))
      .toMatch(/const claudeCode = \{ status:/);
  });

  it('neither the model menu nor the Claude Code card reads the setup wizard again', () => {
    // Sign-in readers must not ask firstRun.getState(): after setup it answers only {currentStep:'COMPLETE'}.
    for (const f of [
      ['src', 'renderer', 'components', 'model', 'availability.ts'],
      ['src', 'renderer', 'components', 'ModelProviderBlocks.tsx'],
    ]) {
      // The bridge ACCESS, not the word — both files name the old signal in
      // their comments so the next reader knows why it went.
      expect(read(...f), `${f.join('/')} reaches window.claude.firstRun for a sign-in answer again`)
        .not.toMatch(/\.firstRun[?.[]/);
      expect(read(...f), `${f.join('/')} reads authComplete again`)
        .not.toMatch(/authComplete\s*[=?.]/);
    }
  });

  it('every surface that cannot answer degrades to "unknown", never to signed-out', () => {
    // An unrecognized status must read as unknown, never "not signed in", or every Claude model is greyed out.
    const avail = read('src', 'renderer', 'components', 'model', 'availability.ts');
    expect(avail, 'availability.ts must normalize an unrecognized status to unknown')
      .toMatch(/return \{ state: 'unknown' \};/);
    const entry = read('src', 'main', 'ipc', 'claude-code.ts');
    expect(entry, 'the entry must answer unknown when the runtime is not wired')
      .toMatch(/CLAUDE_CODE_STATUS[\s\S]{0,500}state: 'unknown'/);
  });
});

// Install Claude Code on demand: a phone must REFUSE (not resolve); a remote desktop runs it.
describe('claude-code:install channel parity', () => {
  const T = 'claude-code:install';
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('exposed in preload.ts through the constant, and in remote-shim.ts', () => {
    expect(bridgeSource('preload')).toContain('ipcRenderer.invoke(IPC.CLAUDE_CODE_INSTALL');
    expect(bridgeSource('shim')).toContain(`invoke('${T}')`);
  });

  it('registered in ipc-handlers.ts and remote-server.ts', () => {
    expect(read('src', 'shared', 'backend-contract.ts')).toContain(`CLAUDE_CODE_INSTALL: '${T}'`);
    expectTableEntry('claude-code', 'CLAUDE_CODE_INSTALL', T);
  });

});

describe('first-run local channels', () => {
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('every one is invoked by preload and answered by the remote shim', () => {
    const preload = bridgeSource('preload');
    const shim = bridgeSource('shim');
    for (const [constName, method] of [
      ['FIRST_RUN_LOCAL_SETUP', 'localSetup'],
      ['FIRST_RUN_CONNECT_LOCAL_APP', 'connectLocalApp'],
      ['FIRST_RUN_LOCAL_DOWNLOAD', 'localDownload'],
      ['FIRST_RUN_RESUME_LOCAL_DOWNLOAD', 'resumeLocalDownload'],
    ]) {
      expect(preload, `${constName} never invoked by preload`).toContain(`ipcRenderer.invoke(IPC.${constName}`);
      expect(shim, `${method} missing from remote-shim firstRun`).toMatch(new RegExp(`\\b${method}:`));
    }
  });

  it('the band channels are registered for every launch, not only during setup', () => {
    // Read AFTER setup, when main.ts wires no wizard: registerIpcHandlers binds what the entries read.
    const entries = read('src', 'main', 'ipc', 'first-run.ts');
    expect(entries, 'no table entry').toContain('name: IPC.FIRST_RUN_LOCAL_DOWNLOAD,');
    expect(entries, 'no table entry').toContain('name: IPC.FIRST_RUN_RESUME_LOCAL_DOWNLOAD,');
    expect(read('src', 'main', 'ipc-handlers.ts')).toContain('bindFirstRunNative(');
  });

  it('both first-run registrations wire the setup channels', () => {
    const main = read('src', 'main', 'main.ts');
    // Both first-run paths bind their manager and wire the download hand-off.
    expect(main.match(/bindFirstRunManager\(\{/g)?.length ?? 0).toBe(2);
    expect(main.match(/wireSetupDownloadHandoff\(\(\) =>/g)?.length ?? 0).toBe(2);
  });
});

// The kill switch and lock-out guard are one-line wiring in main.ts that nothing else reads; deletion is silent.
describe('Sign in with ChatGPT - the wiring that has no other guard', () => {
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('the kill switch reaches the handlers, the background poll and the first-run arm', () => {
    // The switch is applied where the runtime is built (create-runtime.ts).
    const handlers = read('src', 'main', 'create-runtime.ts');
    const main = read('src', 'main', 'main.ts');
    const chores = read('src', 'main', 'launch-chores.ts'); // both boot files build the account object here
    // 1. The handlers, the provider row and the catalog.
    expect(handlers, 'the kill switch no longer gates the user-facing handle')
      .toMatch(/chatgptForUi[^\n]*process\.env\.YOUCODED_CHATGPT !== '0'/);
    // 2. The background usage poll refreshes the token, and a rejected refresh deletes the saved sign-in: ungated, "off"
    //    would sign the user out.
    expect(chores, 'ChatGptAuth is constructed without the pollUsage gate')
      .toMatch(/pollUsage:\s*chatgptEnabled/);
    expect(chores, 'the kill switch is not read into chatgptEnabled')
      .toMatch(/const chatgptEnabled = process\.env\.YOUCODED_CHATGPT !== '0'/);
    // 3. The first-run arm, which would open a browser tab and bind port 1455: it gets a null account when off.
    expect(main, "the late sign-in path hands the wizard's ChatGPT arm an account despite the kill switch")
      .toMatch(/chatgptAuth: chatgptEnabled \? chatgptAuth : null/);
    expect(read('src', 'main', 'ipc', 'first-run.ts'), "the wizard's ChatGPT arm ignores a null (switched-off) account")
      .toMatch(/mode === 'chatgpt' && wizard\?\.chatgptAuth/);
  });

  it('re-showing the setup wizard marks setup complete first, so it cannot strand an established install', () => {
    const main = read('src', 'main', 'launch-chores.ts'); // createLateFirstRun, used by both boot files
    const i = main.indexOf("forceStep('AUTHENTICATE'");
    expect(i, 'the wizard is no longer re-shown - update this guard').toBeGreaterThan(0);
    // Completion must be marked before forceStep('AUTHENTICATE') writes the state isFirstRun() reads, or closing without
    // signing in re-runs the installers on a working install with no way out.
    expect(main.slice(Math.max(0, i - 400), i), 'markSetupCompleted() must run before forceStep(AUTHENTICATE)')
      .toContain('markSetupCompleted()');
  });
});

// YouCoded Pages connections, keys and `pages:fetch`. A phone can reach the approval screen, so a missing remote
// surface would leave Allow doing nothing.
describe('pages:* Phase 2 channel parity', () => {
  const PHASE_2 = [
    'pages:approve', 'pages:remove-connection', 'pages:refresh',
    'pages:saved-keys', 'pages:delete-saved-key', 'pages:fetch',
  ];
  // The live socket: handlers are in pages/pages-ipc.ts and pages-remote.ts; preload inlines the strings and hands them
  // to main through PAGE_SOCKET_CHANNELS (shared/pages-types.ts).
  const SOCKET = ['pages:socket-open', 'pages:socket-send', 'pages:socket-close', 'pages:socket-ping'];
  const SOCKET_EVENT = 'pages:socket-event';
  // Camera video (step 3): its three calls are listed beside the socket's everywhere; its events ride SOCKET_EVENT.
  const VIDEO = ['pages:video-start', 'pages:video-stop', 'pages:video-ping'];
  const read = (...p: string[]) => readSourceFile(path.join(__dirname, '..', ...p));

  it('every type is declared in shared/backend-contract.ts and sent by preload', () => {
    const shared = read('src', 'shared', 'backend-contract.ts');
    const preload = bridgeSource('preload');
    for (const t of PHASE_2) {
      expect(shared, t).toContain(`'${t}'`);
      expect(preload, t).toContain(`'${t}'`);
    }
  });

  // One table entry each (main/ipc/pages.ts).
  it('every type is served by one channel-table entry, with no hand-written copy left', () => {
    for (const t of PHASE_2) expectTableEntry('pages', konstOf(t), t);
  });

  it('every type is invoked by the remote shim', () => {
    // The pages bridge left remote-shim.ts for remote-pages-bridge.ts when the live socket arrived (the shim is at its line budget).
    const shim = read('src', 'renderer', 'remote-pages-bridge.ts');
    for (const t of PHASE_2) expect(shim, t).toContain(`invoke('${t}'`);
  });

  it('main, not the renderer, is where a pasted key from a phone is refused', () => {
    // The door that took the call says whether the caller is remote (never the payload): no keys from a phone.
    expect(read('src', 'main', 'ipc', 'pages.ts')).toMatch(/\.approve\([\s\S]{0,200}?remote: ctx\.door === 'remote'/);
    expect(read('src', 'main', 'ipc-handlers.ts')).not.toMatch(/pagesService\.approve\(/);
  });

  // Live sockets and camera video are table entries too; a socket's owner is the calling window or phone
  // (pages/page-owner.ts). Behaviour: pages-ipc.test.ts, pages-remote.test.ts.
  it('every live socket and camera video call is ONE table entry, declared in the contract, preload and the phone shim', () => {
    const types = read('src', 'shared', 'pages-types.ts');
    const preload = bridgeSource('preload');
    const contract = read('src', 'shared', 'backend-contract.ts');
    const shim = read('src', 'renderer', 'remote-pages-bridge.ts');
    for (const t of [...SOCKET, ...VIDEO]) {
      expect(types, t).toContain(`'${t}'`);
      expect(contract, t).toContain(`'${t}'`);
      expect(preload, t).toContain(`'${t}'`);
      expect(shim, t).toContain(`invoke('${t}'`);
      expectTableEntry('pages', konstOf(t), t);
    }
    // The strings pages-types hands main equal the contract's.
    expect(PAGE_SOCKET_CHANNELS).toEqual({ open: 'pages:socket-open', send: 'pages:socket-send', close: 'pages:socket-close', ping: 'pages:socket-ping', event: SOCKET_EVENT });
    expect(PAGE_VIDEO_CHANNELS).toEqual({ start: 'pages:video-start', stop: 'pages:video-stop', ping: 'pages:video-ping' });
  });

  it('the socket-event push is declared, subscribed in preload, handled by the shim, and sent only to the owner', () => {
    expect(read('src', 'shared', 'pages-types.ts')).toContain(`'${SOCKET_EVENT}'`);
    expect(bridgeSource('preload')).toContain(`'${SOCKET_EVENT}'`);
    expect(bridgeSource('shim')).toContain(`case '${SOCKET_EVENT}':`);
    const owner = read('src', 'main', 'pages', 'page-owner.ts');
    expect(owner).toContain('PAGE_SOCKET_CHANNELS.event');
    // A phone's events never go through broadcast or the restore queue.
    expect(owner).not.toMatch(/\.broadcast\(|enqueueForRestoring/);
    // The owner comes from the DOOR (the calling window or this phone), never from the request.
    expect(read('src', 'main', 'ipc', 'pages.ts')).toMatch(/ctx\.clientId[\s\S]{0,200}?clientOwnerKey/);
  });

  it('a window or phone going away stops its sockets and videos (one closeOwner call covers both)', () => {
    expect(read('src', 'main', 'pages', 'page-owner.ts')).toContain('svc.closeOwner(key)');
    // That a dropped client's sockets close is a behaviour test: remote-server-connections.test.ts (the real removeClient path).
    expect(read('src', 'main', 'remote-server.ts')).toContain('closeOwner(clientOwnerKey(client.id))');
    expect(read('src', 'shared', 'pages-types.ts')).toContain('PAGE_VIDEO_CHANNELS');
  });
});

// Terminal flow-control ack is desktop-window-only by design: a slow phone must never stall the desktop. The phone
// door refuses it silently; do not "fix" parity.
describe('session:terminal-ack (terminal flow control)', () => {
  const preload = bridgeSource('preload');
  const contract = readSource('src', 'shared', 'backend-contract.ts');
  const sessionTable = readSource('src', 'main', 'ipc', 'session.ts');
  const handlers = readSource('src', 'main', 'ipc-handlers.ts');
  const shim = bridgeSource('shim');

  it('desktop: the same channel string in preload and the contract, sent by ackOutput, handled in main through the table', () => {
    expect(preload).toContain("TERMINAL_ACK: 'session:terminal-ack'");
    expect(contract).toContain("TERMINAL_ACK: 'session:terminal-ack'");
    expect(preload).toMatch(/ackOutput:[^\n]*\n[^\n]*ipcRenderer\.send\(IPC\.TERMINAL_ACK/);
    expect(sessionTable).toMatch(/name: IPC\.TERMINAL_ACK, kind: 'on', desktopOnly: true, refusal: \{ kind: 'silent' \}/);
    expect(handlers).toContain('terminalOutput.ack(');
    expect(readSource('src', 'main', 'terminal-output-router.ts')).toContain('const ack = (');
  });

  it('remote clients: the shim sends nothing, and the host refuses a stray one silently so it never reaches the PTY worker', () => {
    expect(shim).toMatch(/ackOutput: \(_sessionId: string, _chars: number\) => \{\}/);
    expect(shim).not.toMatch(/fire\('session:terminal-ack'/);
    expect(readSource('src', 'main', 'remote-server.ts')).not.toMatch(/ackOutput|bounceSize/);
  });

  it('the repaint request is desktop-window-only the same way: shim no-op, silent refusal for a phone', () => {
    expect(preload).toContain("TERMINAL_REPAINT: 'session:terminal-repaint'");
    expect(contract).toContain("TERMINAL_REPAINT: 'session:terminal-repaint'");
    expect(sessionTable).toMatch(/name: IPC\.TERMINAL_REPAINT, kind: 'on', desktopOnly: true, refusal: \{ kind: 'silent' \}/);
    expect(shim).toMatch(/requestRepaint: \(_sessionId: string\) => \{\}/);
  });

});
