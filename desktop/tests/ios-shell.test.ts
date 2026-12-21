// The iPhone app's shell (ios/) against the page and the backend it hosts. WHY these are desktop tests: the shell is
// Swift and only compiles on a Mac (CI: ios-ci.yml), but the things it must agree on live in THIS codebase — the list
// of phone-only calls the page makes, the page's private address, the backend's host methods, the worker threads the
// bundle must carry. A mismatch is a button that waits two minutes and fails, or an app that shows a blank page, and
// none of that fails a Swift build.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { IOS_PAGE_ORIGIN, ANDROID_PAGE_ORIGIN } from '../src/shared/android-page-origin';
import { IOS_LOCAL_CAPABILITIES, ANDROID_LOCAL_CAPABILITIES, DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES, normalizeCapabilities } from '../src/shared/capabilities';
import { isAllowedWsOrigin } from '../src/main/remote-origin';

const repo = path.join(__dirname, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(repo, ...p), 'utf8');
const swift = (name: string) => read('ios', 'YouCoded', name);

describe('the iPhone app answers exactly what the page asks it', () => {
  const page = read('desktop/src/renderer/remote-shim.ts') + read('desktop/src/renderer/android-local-bridge.ts');
  const fromPage = new Set([...page.matchAll(/invokeAndroidHost\('([^']+)'/g)].map((m) => m[1]));
  const bridge = swift('HostJsBridge.swift');
  const typesBlock = bridge.slice(bridge.indexOf('static let types: [String] = ['), bridge.indexOf(']', bridge.indexOf('static let types: [String] = [') + 32));
  const declared = new Set([...typesBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  const handled = new Set([...bridge.matchAll(/^\s*case "([a-z]+:[a-z-]+)"/gm)].map((m) => m[1]));

  it('finds the lists (the scan itself works)', () => {
    expect(fromPage.size).toBeGreaterThan(5);
    expect(declared.size).toBeGreaterThan(5);
    expect(handled.size).toBeGreaterThan(5);
  });

  it('every type the page sends is one the iPhone app answers', () => {
    expect([...fromPage].filter((t) => !handled.has(t))).toEqual([]);
  });

  it('every type it answers is declared, and every declared type is answered', () => {
    expect([...handled].sort()).toEqual([...declared].sort());
  });

  it('answers the same list as the Android app (one page, two phones)', () => {
    const kotlin = read('app/src/main/kotlin/com/youcoded/app/bridge/HostJsBridge.kt');
    const block = kotlin.slice(kotlin.indexOf('val TYPES = listOf('), kotlin.indexOf(')', kotlin.indexOf('val TYPES = listOf(')));
    const android = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    expect([...declared].sort()).toEqual(android);
  });

  it('pushes only the events the page listens for', () => {
    const pushed = new Set([...bridge.matchAll(/push\("([a-z]+:[a-z-]+)"/g)].map((m) => m[1]));
    expect([...pushed].sort()).toEqual(['system:back', 'system:open-session', 'voice:event']);
  });
});

describe('the backend\'s calls to the phone', () => {
  it('the iPhone app handles every method the backend sends its host', () => {
    const backend = ['desktop/src/main/headless/electron-headless.ts', 'desktop/src/main/headless/host-bridge.ts', 'desktop/src/main/headless/headless-boot.ts']
      .map((f) => read(f)).join('\n');
    const sent = new Set([...backend.matchAll(/host(?:Call|Notify)(?:<[^>]*>)?\('([A-Za-z]+)'/g)].map((m) => m[1]));
    const root = swift('RootViewController.swift');
    const start = root.indexOf('private func handleHostCall(');
    const handled = new Set([...root.slice(start, root.indexOf('private func openLink', start)).matchAll(/case "([A-Za-z]+)":/g)].map((m) => m[1]));
    expect(sent.size).toBeGreaterThan(4);
    expect([...sent].filter((m) => !handled.has(m))).toEqual([]);
  });

  it('the app starts the backend with the entry, the environment names and the ready line the backend uses', () => {
    const runner = swift('BackendRunner.swift');
    // The app starts the small loader, which the build writes and which loads the real bundle inside a try.
    expect(runner).toContain('dist/main/headless/ios-boot.js');
    const build = read('ios/runtime/build-backend.mjs');
    expect(build).toContain("dist/main/headless/ios-boot.js");
    expect(build).toContain("require('./ios-main.js')");
    for (const name of ['YOUCODED_HEADLESS_PORT', 'YOUCODED_SECRETS_ON_STDIN', 'YOUCODED_USER_DATA', 'YOUCODED_HOST_SOCKET', 'YOUCODED_HOST_TOKEN', 'YOUCODED_HOST_OS', 'YOUCODED_APP_VERSION']) {
      expect(runner).toContain(`"${name}"`);
    }
    const backend = read('desktop/src/main/headless/headless-main.ts') + read('desktop/src/main/headless/headless-boot.ts')
      + read('desktop/src/main/headless/host-bridge.ts') + read('desktop/src/main/headless/electron-headless.ts');
    for (const name of ['YOUCODED_HEADLESS_PORT', 'YOUCODED_SECRETS_ON_STDIN', 'YOUCODED_USER_DATA', 'YOUCODED_HOST_SOCKET', 'YOUCODED_HOST_TOKEN', 'YOUCODED_HOST_OS', 'YOUCODED_APP_VERSION']) {
      expect(backend).toContain(name);
    }
    expect(runner).toContain('YOUCODED_HEADLESS_READY');
    expect(read('desktop/src/main/headless/headless-boot.ts')).toContain('YOUCODED_HEADLESS_READY');
    // The line the backend prints instead of exiting (an exit would end the whole app).
    expect(runner).toContain('YOUCODED_HEADLESS_EXIT');
    expect(read('desktop/src/main/headless/ios-compat.ts')).toContain('YOUCODED_HEADLESS_EXIT');
  });
});

describe('Claude Code in the box', () => {
  // WHY: the box is four parts that only meet on a phone (backend registration, a thread, a hidden page, Swift).
  // Each name below is written in two of them; a rename on one side would otherwise surface only on a device.
  it('the app answers the backend\'s request to start the box, and tells it whether this iPhone can', () => {
    const register = read('ios/runtime/box/register.ts');
    expect(register).toContain("hostCall('boxStart'");
    expect(swift('RootViewController.swift')).toContain('case "boxStart":');
    expect(register).toContain('YOUCODED_BOX');
    expect(swift('BackendRunner.swift')).toContain('"YOUCODED_BOX"');
  });

  it('the build produces the session thread the registration starts, with the box in place of the terminal library', () => {
    const build = read('ios/runtime/build-backend.mjs');
    expect(build).toContain("out: 'ios-box/pty-thread.js'");
    expect(read('ios/runtime/box/register.ts')).toContain("__ycPath('dist/ios-box/pty-thread.js')");
    expect(build).toContain("alias: { 'node-pty': path.join(BOX_DIR, 'node-pty-box.ts') }");
  });

  it('every file the box\'s page loads is copied beside it, and the app opens that page', () => {
    const copy = read('ios/build-resources.sh');
    const worker = read('ios/runtime/box/page/host-worker.mjs');
    const own = [...worker.matchAll(/from '\.\/([\w-]+\.mjs)'/g)].map((m) => m[1]);
    expect(own.sort()).toEqual(['box-fs.mjs', 'box-net.mjs']);
    for (const file of ['host.html', 'host-worker.mjs', ...own]) expect(copy).toContain(`runtime/box/page/${file}"`);
    expect(read('ios/runtime/box/page/host.html')).toContain("new Worker('host-worker.mjs'");
    expect(swift('BoxHost.swift')).toContain('"/host.html"');
    // The page reports to the app under the name the app listens on.
    expect(read('ios/runtime/box/page/host.html')).toContain('messageHandlers.box.postMessage');
    expect(swift('BoxHost.swift')).toContain('add(self, name: "box")');
  });

  it('a hook connection that came out of the box is served by the app\'s hook relay, answer included', async () => {
    // WHY: on an iPhone the hook scripts cannot reach a socket of the phone, so their connections are handed to the
    // relay directly (HookRelay.accept, through claude-box.ts's inlet). A permission prompt must still get its answer.
    const { PassThrough, Duplex } = await import('stream');
    const { HookRelay } = await import('../src/main/hook-relay');
    const { setHookInlet, hookInlet } = await import('../src/main/claude-box');
    const relay = new HookRelay('never-listened-on');
    setHookInlet((connection) => relay.accept(connection));
    try {
      const toRelay = new PassThrough(); const fromRelay = new PassThrough();
      const connection = Duplex.from({ readable: toRelay, writable: fromRelay });
      const event = new Promise<any>((ok) => relay.once('hook-event', ok));
      hookInlet()!(connection);
      toRelay.write(JSON.stringify({ hook_event_name: 'PermissionRequest', _desktop_session_id: 'box-session', tool_name: 'Bash', tool_input: { command: 'ls' } }) + '\n');
      const got = await event;
      expect(got.type).toBe('PermissionRequest');
      expect(got.sessionId).toBe('box-session');
      let answer = '';
      fromRelay.on('data', (d) => { answer += String(d); });
      expect(relay.respond(got.payload._requestId, { decision: { behavior: 'allow' } })).toBe(true);
      await new Promise((ok) => fromRelay.once('end', ok));
      expect(JSON.parse(answer).decision.behavior).toBe('allow');
    } finally { setHookInlet(null); relay.stop(); }
  });

  it('with a box, a session does not wait for a Node on the phone (there is none to install)', async () => {
    const { ensureNode } = await import('../src/main/prerequisite-installer');
    const { setClaudeBox } = await import('../src/main/claude-box');
    const before = process.env.YOUCODED_HOST_OS;
    try {
      process.env.YOUCODED_HOST_OS = 'ios';
      setClaudeBox({ available: () => true, ensure: async () => {}, startWorker: () => { throw new Error('unused'); }, runClaude: async () => ({ stdout: '', stderr: '' }) });
      expect(await ensureNode()).toEqual({ success: true });
    } finally {
      setClaudeBox(null);
      if (before === undefined) delete process.env.YOUCODED_HOST_OS; else process.env.YOUCODED_HOST_OS = before;
    }
  });

  it('with a box, installing Claude Code is waiting for the box to start, and its failure is the install\'s', async () => {
    const { installClaude } = await import('../src/main/prerequisite-installer');
    const { setClaudeBox } = await import('../src/main/claude-box');
    const before = process.env.YOUCODED_HOST_OS;
    const base = { available: () => true, startWorker: () => { throw new Error('unused'); }, runClaude: async () => ({ stdout: '', stderr: '' }) };
    try {
      process.env.YOUCODED_HOST_OS = 'ios';
      let started = 0;
      setClaudeBox({ ...base, ensure: async () => { started++; } });
      expect(await installClaude()).toEqual({ success: true });
      expect(started).toBe(1);
      setClaudeBox({ ...base, ensure: async () => { throw new Error('the box did not start in time'); } });
      expect(await installClaude()).toEqual({ success: false, error: 'the box did not start in time' });
    } finally {
      setClaudeBox(null);
      if (before === undefined) delete process.env.YOUCODED_HOST_OS; else process.env.YOUCODED_HOST_OS = before;
    }
  });

  it('Claude Code is offered where programs run, or where a box was plugged in and can run', async () => {
    const { canRunClaudeCode, claudeBox, setClaudeBox } = await import('../src/main/claude-box');
    const fake = { available: () => true, ensure: async () => {}, startWorker: () => { throw new Error('unused'); }, runClaude: async () => ({ stdout: '', stderr: '' }) };
    const before = process.env.YOUCODED_HOST_OS;
    try {
      delete process.env.YOUCODED_HOST_OS;
      setClaudeBox(fake);
      // A computer never uses a box, even if one were set.
      expect(canRunClaudeCode()).toBe(true);
      expect(claudeBox()).toBeNull();
      process.env.YOUCODED_HOST_OS = 'ios';
      expect(claudeBox()).not.toBeNull(); // the box, behind its download gate (claude-box.ts `gated`)
      expect(canRunClaudeCode()).toBe(true);
      setClaudeBox({ ...fake, available: () => false });
      expect(canRunClaudeCode()).toBe(false);
      setClaudeBox(null);
      expect(canRunClaudeCode()).toBe(false);
    } finally {
      setClaudeBox(null);
      if (before === undefined) delete process.env.YOUCODED_HOST_OS; else process.env.YOUCODED_HOST_OS = before;
    }
  });
});

describe('the assistant\'s network commands', () => {
  it('every kind of device netscan listens for is declared to iOS, which otherwise reports nothing for it', () => {
    const source = read('ios/runtime/shell/net-commands.ts');
    const kinds = source.slice(source.indexOf('const KINDS'), source.indexOf('export const DISCOVERY_TYPES'));
    const asked = [...kinds.matchAll(/'(_[a-z0-9-]+\._(?:tcp|udp))':/g)].map((m) => m[1]).sort();
    const project = read('ios/project.yml');
    const list = project.slice(project.indexOf('NSBonjourServices:'));
    const declared = [...list.matchAll(/^ +- (_[a-z0-9-]+\._(?:tcp|udp))$/gm)].map((m) => m[1]).sort();
    expect(asked.length).toBeGreaterThan(20);
    expect(declared).toEqual(asked);
  });

  it('a command can ask the app only for the network calls and to run Python, and the app answers each', () => {
    const adapter = read('ios/runtime/shell/adapter.ts');
    const askable = /const ASKABLE = new Set\(\[([^\]]+)\]\)/.exec(adapter)?.[1].match(/[A-Za-z]+/g) ?? [];
    expect(askable.sort()).toEqual(['netDiscover', 'netPing', 'netSweep', 'pyRun']);
    const root = swift('RootViewController.swift');
    for (const method of [...askable, 'pyStop']) expect(root).toContain(`case "${method}":`);
  });

  it('Python: the version fetched for packages is the version shipped, and the build puts its files beside the page', () => {
    const shipped = JSON.parse(read('ios/runtime/package.json')).devDependencies.pyodide;
    expect(read('ios/runtime/shell/python-command.ts')).toContain(`PYODIDE_VERSION = '${shipped}'`);
    const build = read('ios/build-resources.sh');
    for (const f of ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json', 'python-worker.mjs', 'python-page.js']) expect(build).toContain(f);
    // The page loads the starter only on an iPhone, from the folder the build fills.
    expect(read('desktop/src/renderer/index.tsx')).toContain("script.src = 'pyodide/python-page.js'");
  });
});

describe('the page\'s private address', () => {
  it('is the same in the page, the backend\'s origin check and the Swift shell', () => {
    const web = swift('AppWebView.swift');
    const scheme = /static let pageScheme = "([^"]+)"/.exec(web)?.[1];
    const host = /static let pageHost = "([^"]+)"/.exec(web)?.[1];
    expect(`${scheme}://${host}`).toBe(IOS_PAGE_ORIGIN);
    expect(isAllowedWsOrigin(IOS_PAGE_ORIGIN, '127.0.0.1:9901')).toBe(true);
    expect(isAllowedWsOrigin('youcoded-app://evil', '127.0.0.1:9901')).toBe(false);
    expect(IOS_PAGE_ORIGIN).not.toBe(ANDROID_PAGE_ORIGIN);
  });
});

describe('what an iPhone can do', () => {
  it('the iPhone set answers every question the other sets answer', () => {
    expect(Object.keys(IOS_LOCAL_CAPABILITIES).sort()).toEqual(Object.keys(DESKTOP_WINDOW_CAPABILITIES).sort());
    expect(normalizeCapabilities({ ...IOS_LOCAL_CAPABILITIES })).toEqual(IOS_LOCAL_CAPABILITIES);
  });

  it('only the iPhone cannot start programs, and a host that says nothing can (it is older than the iPhone app)', () => {
    expect(IOS_LOCAL_CAPABILITIES.programs).toBe(false);
    expect([DESKTOP_WINDOW_CAPABILITIES.programs, ANDROID_LOCAL_CAPABILITIES.programs, REMOTE_SCREEN_CAPABILITIES.programs]).toEqual([true, true, true]);
    expect(normalizeCapabilities({}).programs).toBe(true);
    expect(normalizeCapabilities({ programs: false }).programs).toBe(false);
  });

  it('nothing that needs a program is on: no git, no terminal to read, no ripgrep search box', () => {
    expect([IOS_LOCAL_CAPABILITIES.git, IOS_LOCAL_CAPABILITIES.terminalScreenRead, IOS_LOCAL_CAPABILITIES.contentSearch]).toEqual([false, false, false]);
    expect(IOS_LOCAL_CAPABILITIES.nativeSessions).toBe(true);
  });

  // GPL-2.0 obligation (deck iphone-app-store Q-2): what the build bundles into the box, the iPhone's Licences list names.
  // A source-text check because the two halves are a shell script and a React file.
  it('names the Linux box it bundles on the iPhone Licences list', () => {
    const build = read('ios', 'build-resources.sh');
    const about = read('desktop', 'src', 'renderer', 'components', 'AboutPopup.tsx');
    const iosLibs = about.slice(about.indexOf('const IOS_LIBS'), about.indexOf('const ANDROID_LIBS'));
    if (build.includes('node_modules/unkernel')) expect(iosLibs).toContain('github.com/pithings/unkernel');
    if (build.includes('UNKERNEL_ALPINE_URL')) expect(iosLibs).toContain('alpinelinux.org');
  });

  // Card #352: GitHub sync and Drive backup both need a program, so Backup & sync is hidden on iPhone only.
  it('only the iPhone hides Backup & sync, and every screen that asks the key honours it', () => {
    expect(IOS_LOCAL_CAPABILITIES.cloudSync).toBe(false);
    expect([DESKTOP_WINDOW_CAPABILITIES.cloudSync, ANDROID_LOCAL_CAPABILITIES.cloudSync, REMOTE_SCREEN_CAPABILITIES.cloudSync]).toEqual([true, true, true]);
    expect(normalizeCapabilities({}).cloudSync).toBe(true);
    const settings = read('desktop', 'src', 'renderer', 'components', 'SettingsPanel.tsx');
    const phoneSettings = settings.slice(settings.indexOf('function AndroidSettings'), settings.indexOf('function DesktopSettings'));
    expect(phoneSettings).toMatch(/getCapabilities\(\)\.cloudSync && <SyncSection/);
    expect(read('desktop', 'src', 'renderer', 'components', 'StatusBar.tsx')).toMatch(/show\('sync-warnings'\) && getCapabilities\(\)\.cloudSync/);
  });

  // Destin, 2026-12-13: Pages are hidden in the iPhone's first App Store version and come back later (card #90).
  it('only the iPhone hides Pages', () => {
    expect(IOS_LOCAL_CAPABILITIES.pages).toBe(false);
    expect([DESKTOP_WINDOW_CAPABILITIES.pages, ANDROID_LOCAL_CAPABILITIES.pages, REMOTE_SCREEN_CAPABILITIES.pages]).toEqual([true, true, true]);
    expect(normalizeCapabilities({}).pages).toBe(true);
  });
});

describe('the backend bundle the app carries', () => {
  it('builds every worker thread the headless backend starts', () => {
    // Read from the build script's text (it lives outside this TypeScript project, so it cannot be imported here).
    const build = read('ios/runtime/build-backend.mjs');
    const block = build.slice(build.indexOf('export const WORKER_ENTRIES = ['), build.indexOf('];', build.indexOf('export const WORKER_ENTRIES = [')));
    const WORKER_ENTRIES = [...block.matchAll(/'([^']+\.ts)'/g)].map((m) => m[1]);
    const srcMain = path.join(repo, 'desktop/src/main');
    const starters: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.ts')) {
          for (const m of fs.readFileSync(p, 'utf8').matchAll(/new Worker\(path\.join\(__dirname, '([^']+)\.js'\)/g)) {
            starters.push(path.relative(path.join(repo, 'desktop/src'), path.join(path.dirname(p), `${m[1]}.ts`)).split(path.sep).join('/'));
          }
          // image-resize-service names its worker through a helper.
          for (const m of fs.readFileSync(p, 'utf8').matchAll(/path\.join\(__dirname, '([a-z-]+-worker)\.js'\)/g)) {
            starters.push(path.relative(path.join(repo, 'desktop/src'), path.join(path.dirname(p), `${m[1]}.ts`)).split(path.sep).join('/'));
          }
        }
      }
    };
    walk(srcMain);
    // Desktop-only workers the headless backend never starts (no PTY, no voice engine, no browser on a phone; no desktop
    // clipboard or screen capture either, and its stand-in nativeImage is always empty, so nothing asks for a PNG).
    // WHY tts-worker and unpack-worker too (card 267 merge, 2026-12-21): the YouCoded basic voice (KittenTTS) and its download unpacking run only in the
    // computer's own app (main.ts wires them; the headless backend never does). Phones read aloud with the phone's own voice or a cloud voice.
    const notOnPhones = new Set(['main/pty-worker.ts', 'main/voice/voice-worker.ts', 'main/png-encode-worker.ts', 'main/voice/tts-worker.ts', 'main/voice/unpack-worker.ts']);
    const wanted = [...new Set(starters)].filter((s) => !notOnPhones.has(s)).sort();
    expect(wanted.length).toBeGreaterThan(1);
    expect([...WORKER_ENTRIES].sort()).toEqual(wanted);
    for (const entry of WORKER_ENTRIES) expect(fs.existsSync(path.join(repo, 'desktop/src', entry))).toBe(true);
  });

  it('pins Node for iOS by checksum', () => {
    const pins = read('ios/runtime/pins.env');
    expect(pins).toMatch(/^NODEJS_MOBILE_SHA256=[0-9a-f]{64}$/m);
    expect(read('ios/runtime/fetch-node.sh')).toContain('NODEJS_MOBILE_SHA256');
  });
});

describe('the box Claude Code runs in', () => {
  const register = read('ios/runtime/box/register.ts');

  it('keeps its page address: the installed Claude Code is stored under it, so a new one downloads everything again', () => {
    const files = swift('BoxPageFiles.swift');
    expect(files).toContain('static let scheme = "youcoded-lab"');
    expect(files).toContain('static let host = "lab"');
  });

  it('holds the screen on while it starts: a locked iPhone cuts the first download off', () => {
    const ensure = register.slice(register.indexOf('function ensure()'), register.indexOf('function openFromBox'));
    expect(ensure).toContain('const awake = powerSaveBlocker.start();');
    expect(ensure).toMatch(/\.finally\(\(\) => \{[^}]*powerSaveBlocker\.stop\(awake\)/);
  });

  it('counts its time limit from the last news, so a slow download that moves is never given up', () => {
    expect(register).toMatch(/if \(said !== lastNews\) \{ lastNews = said; news\(\); \}/);
  });

  it('does not report itself ready when the tools Claude Code needs never arrived', () => {
    const worker = read('ios/runtime/box/page/host-worker.mjs');
    const check = worker.indexOf("tools.out === 'failed' && (await sh('command -v bash git curl node");
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(worker.indexOf('tell({ ready: true'));
  });

  it('reopening the local door on return to the screen is for the iPhone only: Android is never suspended', () => {
    const boot = read('desktop/src/main/headless/headless-boot.ts');
    expect(boot).toContain("if (on && hostOs() === 'ios') void remoteServer.reviveLocalListener(");
    expect(boot).toContain("if (on && hostOs() === 'ios') void reviveSignInListeners();");
  });
});
