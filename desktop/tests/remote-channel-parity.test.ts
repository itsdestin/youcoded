// Every remote channel exists on every surface it needs: the shim (src/renderer/remote-shim.ts),
// the WS host (src/main/remote-server.ts), preload and the desktop IPC handlers.
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSource, readStripped, stripComments, assertPatternMatches } from './helpers/guard-scope';
import { bridgeSource } from './helpers/bridge-source';

describe('remote channels — every channel is answered', () => {
  // WHY: readSource already normalises \r\n/\r — the old inline .replace() here is redundant now.
  const read = (rel: string) => readSource(fileURLToPath(new URL(rel, import.meta.url)));
  const shim = bridgeSource('shim');
  const server = read('../src/main/remote-server.ts');
  // Comment-blanked copies for the guards below: the WHY comments beside a case
  // quote channel names, and a guard reading raw text would count the explanation
  // of a missing case as the case.
  const shimCode = stripComments(bridgeSource('shim'));
  const serverCode = readStripped(fileURLToPath(new URL('../src/main/remote-server.ts', import.meta.url)));

  /** Every `remote:*` channel the shim asks the host for an answer on. */
  function invokedRemoteChannels(): string[] {
    return [...new Set([...shim.matchAll(/invoke\('(remote:[^']+)'/g)].map(m => m[1]))].sort();
  }

  // A remote:* channel is "answered" by a `case` or a channel-table entry (main/ipc/remote-admin.ts) the
  // phone may call or one carrying `refusal: hostAdminRefusal`. Entries are read as text and each
  // constant resolved through the contract.
  const contractSource = read('../src/shared/backend-contract.ts');
  const adminSource = readStripped(fileURLToPath(new URL('../src/main/ipc/remote-admin.ts', import.meta.url)));
  const adminEntries = adminSource.split('defineChannel({').slice(1).map((chunk) => {
    const konst = /name: IPC\.([A-Z0-9_]+)/.exec(chunk)?.[1] ?? '';
    const head = chunk.slice(0, 260);
    return {
      name: new RegExp(`\\b${konst}: '([^']+)'`).exec(contractSource)?.[1] ?? `?${konst}`,
      answered: !/desktopOnly: true/.test(head) && (!/remoteAllowed: false/.test(head) || /refusal: hostAdminRefusal/.test(head)),
      refused: /remoteAllowed: false/.test(head) && /refusal: hostAdminRefusal/.test(head),
    };
  });

  /** Every `remote:*` channel the WS host answers: a `case`, or a table entry that is not left to the unsupported default. */
  function hostedRemoteChannels(): string[] {
    return [...new Set([
      ...[...server.matchAll(/case '(remote:[^']+)':/g)].map(m => m[1]),
      ...adminEntries.filter(e => e.answered).map(e => e.name),
    ])].sort();
  }

  /**
  * remote-server.ts, the host a remote BROWSER talks to, is the channel surface that gets forgotten
  * (desktop works without it). One missing case in a `Promise.all` blanks a whole screen on a phone.
  */
  describe('every remote channel the shim invokes is answered by the host', () => {
    it('leaves none of them to the unsupported default', () => {
      const missing = invokedRemoteChannels().filter(c => !hostedRemoteChannels().includes(c));
      expect(missing).toEqual([]);
    });

    it('finds real channels on both sides, so an empty diff cannot pass vacuously', () => {
      // Without this, deleting `invoke(` from the shim would make the test above pass.
      expect(invokedRemoteChannels()).toContain('remote:status');
      expect(invokedRemoteChannels()).toContain('remote:devices:unpair');
      expect(hostedRemoteChannels().length).toBeGreaterThanOrEqual(invokedRemoteChannels().length);
    });

    it('rejects, rather than resolving, on every channel the host refuses', () => {
      // The host answers `{ok:false}` to host administration, and the shim turns that into a rejection only for
      // channels in REJECT_ON_NOT_OK; otherwise a refusal reads as success. Refusals carry `hostAdminRefusal`.
      expect(adminEntries.filter(e => e.name.startsWith('?'))).toEqual([]);
      const refused = adminEntries.filter(e => e.refused).map(e => e.name).sort();
      expect(refused.length).toBeGreaterThan(0);
      const rejectList = /export const REJECT_ON_NOT_OK[^[]*\[([\s\S]*?)\n\]\);/.exec(shim)?.[1] ?? '';
      const unguarded = refused.filter(c => !rejectList.includes(`'${c}'`));
      expect(unguarded).toEqual([]);
    });
  });

  // ── The file channels the phone's Files screens use: the shim's prefixes need a host answer ──

  const INVOKE = (prefix: string) => new RegExp(`invoke\\('(${prefix}[^']+)'`, 'g');
  const CASE = (prefix: string) => new RegExp(`case '(${prefix}[^']+)':`, 'g');
  const unique = (src: string, re: RegExp) => [...new Set([...src.matchAll(re)].map(m => m[1]))].sort();

  /**
  * File channels the host deliberately does NOT answer: every one is a WRITE. A phone that asks gets the
  * `unsupported` refusal. Bridge one and delete its row (the checks fail on a stale exemption).
  */
  const FILE_WRITES_NOT_OVER_REMOTE = [
    'artifacts:save',
    'artifacts:append-version',
    'artifacts:import-file',
    'artifacts:include-external',
    'artifacts:exclude',
    'artifacts:delete-project',
    'artifacts:rename',
    'artifacts:remove-record',
    'artifacts:restore-version',
    'artifacts:versions',
    'project:write-context-file',
  ];

  // The artifacts: and project: channels are channel-table entries, so "answered" means an entry without
  // `remoteAllowed: false`. Read as text, constants resolved through the contract.
  const contract = read('../src/shared/backend-contract.ts');
  const valueOf = (konst: string) => new RegExp(`\\b${konst}: '([^']+)'`).exec(contract)?.[1];
  function tableEntries(file: string): Array<{ name: string; phone: boolean }> {
    const src = readStripped(fileURLToPath(new URL(`../src/main/ipc/${file}.ts`, import.meta.url)));
    return src.split('defineChannel({').slice(1).map((chunk) => {
      const konst = /name: IPC\.([A-Z0-9_]+)/.exec(chunk)?.[1] ?? '';
      const head = chunk.slice(0, 200);
      return { name: valueOf(konst) ?? `?${konst}`, phone: !/remoteAllowed: false|desktopOnly: true/.test(head) };
    });
  }
  const hostedFileChannels = (prefix: string) => [
    ...unique(serverCode, CASE(prefix)),
    ...[...tableEntries('artifacts'), ...tableEntries('project')].filter((e) => e.phone && e.name.startsWith(prefix)).map((e) => e.name),
  ];
  const refusedByTable = () => [...tableEntries('artifacts'), ...tableEntries('project')].filter((e) => !e.phone).map((e) => e.name);

  describe('every file channel a phone reads through is answered by the host', () => {
    it('the patterns can see real channels on both sides, so an empty diff is not vacuous', () => {
      assertPatternMatches(INVOKE('artifacts:'), "invoke('artifacts:get', { projectRoot, artifactId })", 'a shim invoke of an artifacts: channel');
      expect(unique(shimCode, INVOKE('artifacts:'))).toContain('artifacts:get');
      expect(hostedFileChannels('artifacts:')).toContain('artifacts:get');
      expect(unique(shimCode, INVOKE('project:'))).toContain('project:list-context');
      expect(hostedFileChannels('project:')).toContain('project:list-context');
      // Every entry's constant resolved to a real channel string (a typo would read as "?KONST").
      expect([...tableEntries('artifacts'), ...tableEntries('project')].filter((e) => e.name.startsWith('?'))).toEqual([]);
    });

    for (const prefix of ['artifacts:', 'project:']) {
      it(`leaves no ${prefix} read to the unsupported default`, () => {
        const invoked = unique(shimCode, INVOKE(prefix));
        const hosted = hostedFileChannels(prefix);
        const missing = invoked.filter(c => !hosted.includes(c) && !FILE_WRITES_NOT_OVER_REMOTE.includes(c));
        expect(missing).toEqual([]);
      });
    }

    it('the exemption list is honest: each entry is still invoked by the shim and still refused to a phone', () => {
      const invoked = [...unique(shimCode, INVOKE('artifacts:')), ...unique(shimCode, INVOKE('project:'))];
      const hosted = [...hostedFileChannels('artifacts:'), ...hostedFileChannels('project:')];
      expect(FILE_WRITES_NOT_OVER_REMOTE.filter(c => !invoked.includes(c))).toEqual([]);
      // A write that gained a phone-allowed entry is bridged now; its row here would claim otherwise.
      expect(FILE_WRITES_NOT_OVER_REMOTE.filter(c => hosted.includes(c))).toEqual([]);
      // And the table really does refuse every one of them (the answer the phone has always been given).
      expect(FILE_WRITES_NOT_OVER_REMOTE.filter(c => !refusedByTable().includes(c))).toEqual([]);
    });
  });

  // ── Bare frames: `client:ready` has no id and no reply, so the prefix guards cannot see it. Checked as a
  // PAIR: if either side names it, the other must ──
  describe('the bare frames batch 2 adds are named on both ends or neither', () => {
    // pty:reset is not pushed by the host: a session:open answer carries `reset`, replayed locally.
    for (const name of ['client:ready']) {
      it(`${name}`, () => {
        const inShim = shimCode.includes(`'${name}`);
        const inHost = serverCode.includes(`'${name}`);
        expect(inShim, `${name}: shim ${inShim ? 'names' : 'lacks'} it, host ${inHost ? 'names' : 'lacks'} it`).toBe(inHost);
      });
    }
  });
});

describe('remote channels — device list channels', () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const preload = bridgeSource('preload');
  const handlers = read('../src/main/ipc-handlers.ts');
  const shim = bridgeSource('shim');
  const CHANNELS = ['remote:devices:list', 'remote:devices:rename', 'remote:devices:unpair'];

  describe('the device list exists on every surface', () => {
    it('each channel is registered in preload, the desktop handlers and the shim', () => {
      // WHY a parity test and not a type: a bridge type (SharedBridge in shared/backend-contract.ts)
      // compares SHAPES, so a channel missing from one side of the bridge type-checks and
      // then does nothing at runtime.
      for (const c of CHANNELS) {
        expect(preload).toContain(`'${c}'`);
        expect(shim).toContain(`'${c}'`);
      }
      // The three are channel-table entries (remote-admin.ts).
      const adminEntries = read('../src/main/ipc/remote-admin.ts');
      expect(adminEntries).toContain('name: IPC.REMOTE_DEVICES_LIST');
      expect(adminEntries).toContain('name: IPC.REMOTE_DEVICES_RENAME');
      expect(adminEntries).toContain('name: IPC.REMOTE_DEVICES_UNPAIR');
      expect(handlers).not.toContain('ipcMain.handle(IPC.REMOTE_DEVICES');
    });

    it('the channel that looked like it removed access is gone, not merely unused', () => {
      // remote:disconnect-client closed the socket and left the credential valid. Keeping it
      // beside Unpair would put two near-identical labels with very different consequences
      // next to each other.
      expect(preload).not.toContain('disconnectClient');
      expect(shim).not.toContain('disconnectClient:');
      expect(read('../src/main/remote-server.ts')).not.toContain('disconnectClient(clientId: string)');
      // No case in the WS host either: an explicit `{ok:false}` would resolve as a value in released shims,
      // while the default `{unsupported:true}` every version rejects.
      expect(read('../src/main/remote-server.ts')).not.toContain("case 'remote:disconnect-client'");
    });
  });
});

// The strip's two channels on every surface: preload declares them, desktop IPC answers not-remote, the
// shim implements them, the host handles remote:rehydrate.
describe('remote channels — rehydrate channels', () => {
  const src = (...p: string[]) => readStripped(join(__dirname, '..', 'src', ...p));

  describe('remote:rehydrate and remote:conversation-status surfaces', () => {
    it('both IPC maps name remote:rehydrate', () => {
      const constant = /REMOTE_REHYDRATE:\s*'remote:rehydrate'/;
      assertPatternMatches(constant, "REMOTE_REHYDRATE: 'remote:rehydrate',", 'the IPC map entry');
      expect(bridgeSource('preload')).toMatch(constant);
      expect(src('shared', 'backend-contract.ts')).toMatch(constant);
    });

    it('preload declares rehydrate, reportFill and the status push', () => {
      const preload = bridgeSource('preload');
      const invoke = /rehydrate:\s*\(\)\s*=>\s*ipcRenderer\.invoke\(IPC\.REMOTE_REHYDRATE\)/;
      assertPatternMatches(invoke, 'rehydrate: () => ipcRenderer.invoke(IPC.REMOTE_REHYDRATE)', 'the preload invoke');
      expect(preload).toMatch(invoke);
      const report = /reportFill:\s*\([^)]*\)\s*=>\s*\{\s*\}/;
      assertPatternMatches(report, 'reportFill: (_report: { round?: number; failed?: number }) => {}', 'an empty arrow');
      expect(preload).toMatch(report);
      const status = /remoteConversationStatus:\s*\([^)]*\)\s*=>\s*\(\)\s*=>\s*\{\s*\}/;
      assertPatternMatches(status, 'remoteConversationStatus: (_cb: unknown) => () => {}', 'a no-op subscriber');
      expect(preload).toMatch(status);
    });

    it('desktop IPC answers not-remote — a desktop has no remote copy to refresh', () => {
      const handler = /ipcMain\.handle\(IPC\.REMOTE_REHYDRATE,[\s\S]{0,300}?ok:\s*false,\s*code:\s*'not-remote'/;
      assertPatternMatches(handler, "ipcMain.handle(IPC.REMOTE_REHYDRATE, async () => ({ ok: false, code: 'not-remote' }))", 'the refusal');
      expect(src('main', 'ipc-handlers.ts')).toMatch(handler);
    });

    it('the shim starts a Refresh round and exposes reportFill and the status push', () => {
      const shim = bridgeSource('shim');
      // Refresh is filled by App through session:open; the shim only starts the round.
      const start = /dispatchEvent\(new CustomEvent\(REMOTE_REFRESH_EVENT/;
      assertPatternMatches(start, 'window.dispatchEvent(new CustomEvent(REMOTE_REFRESH_EVENT, {', 'the shim Refresh');
      expect(shim).toMatch(start);
      expect(shim).toMatch(/reportFill:\s*\(/);
      expect(shim).toMatch(/remoteConversationStatus:\s*\(/);
    });

    it('the workbench no longer lists them as mock-only', () => {
      const mockOnly = src('renderer', 'dev', 'workbench', 'mock-only.ts');
      expect(mockOnly).not.toMatch(/channel:\s*'on\.remoteConversationStatus'/);
      expect(mockOnly).not.toMatch(/channel:\s*'remote\.rehydrate'/);
    });
  });
});
