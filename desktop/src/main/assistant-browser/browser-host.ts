// The Browser's worker (an Electron utilityProcess): BrowserService, settings, installer and permission
// engine, talking over `parentPort`. No Electron APIs, so tests run createBrowserHost directly. A
// separate process because Playwright's CDP and screencast work must not load the main thread.
import * as path from 'path';
import { chromium } from 'playwright-core';
import { BrowserService, firstLine } from './browser-service';
import { BrowserSettings } from './browser-settings';
import { BrowserInstaller, playwrightCliPath } from './browser-installer';
import { discoverBrowsers, defaultDiscoveryEnv, pickBrowser, type FoundBrowser } from './browser-discovery';
import { BrowserPolicy, installNavigationGuard, navigationVerdict, openForPerson, personLoadError, runBrowserTool, type RunnerEnv } from './browser-tool-runners';
import { findMyChrome } from './browser-my-chrome';
import type { BrowserCommand, MainToWorker, WorkerToMain } from './browser-protocol';
import type { BrowserInfo } from '../../shared/browser-types';

const SHOT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export interface HostPort {
  postMessage(msg: WorkerToMain): void;
  on(event: 'message', cb: (e: { data: MainToWorker }) => void): void;
}

export interface BrowserHostOptions {
  /** Test seams. */
  forceHeadless?: boolean;
  discover?: () => Promise<FoundBrowser[]>;
  cliPath?: string;
  /** The screens' pixel density, from the app (argv). */
  pixelRatio?: number;
  /** The computer's Downloads folder, from the app (argv). */
  downloadsDir?: string;
}

export function createBrowserHost(port: HostPort, rootDir: string, hostOpts: BrowserHostOptions = {}) {
  const send = (m: WorkerToMain) => port.postMessage(m);
  const log = (level: 'INFO' | 'WARN' | 'ERROR', msg: string, data?: Record<string, unknown>) => send({ t: 'log', level, msg, data });
  const settings = new BrowserSettings(rootDir);
  const browsersDir = path.join(rootDir, 'browsers');
  let found: FoundBrowser[] | null = null;
  const discover = async (refresh = false): Promise<FoundBrowser[]> => {
    // An empty list is looked for again: a browser installed since would otherwise need an app restart.
    if (!found?.length || refresh) found = await (hostOpts.discover ?? (() => discoverBrowsers(defaultDiscoveryEnv(browsersDir))))();
    return found;
  };

  const service = new BrowserService({
    rootDir,
    chromium,
    forceHeadless: hostOpts.forceHeadless,
    pixelRatio: hostOpts.pixelRatio,
    downloadsDir: hostOpts.downloadsDir,
    log,
    findMyChrome: () => findMyChrome(),
    // The page-load check (home network / metadata), for every page and iframe.
    requestGuard: (sid, url) => navigationVerdict(env, sid, url),
    guardPage: (sid, page) => installNavigationGuard(env, sid, page),
    // Closing the shown window = choosing hidden (the window doesn't come back next start).
    onWindowClosedByPerson: async () => {
      await settings.update({ showWindow: false });
      send({ t: 'info-changed' });
    },
    getLaunchConfig: async () => {
      const prefs = await settings.read();
      return { showWindow: prefs.showWindow, myChrome: prefs.useMyChrome, browser: pickBrowser(await discover(), prefs.preferredBrowser) };
    },
  });

  let cliPath: string;
  try { cliPath = hostOpts.cliPath ?? playwrightCliPath(); } catch { cliPath = ''; }
  const installer = new BrowserInstaller({
    browsersDir,
    cliPath,
    onChange: (s) => {
      service.downloadPercent = s.phase === 'downloading' ? s.percent : null;
      service.installError = s.phase === 'failed' ? s.error ?? 'The download stopped.' : null;
      if (s.phase === 'done') void discover(true);
      if (s.phase === 'failed') log('WARN', 'Browser download failed', { error: s.error });
      service.emitAll();
      send({ t: 'info-changed' });
    },
  });

  const env: RunnerEnv = { service, settings, installer, policy: new BrowserPolicy() };
  service.on('state', (state) => send({ t: 'state', state }));
  service.on('frame', (frame) => send({ t: 'frame', frame }));
  void service.pruneOld(SHOT_MAX_AGE_MS);

  const calls = new Map<number, AbortController>();

  async function info(): Promise<BrowserInfo> {
    const prefs = await settings.read();
    const browsers = await discover();
    return {
      running: service.isRunning(),
      browsers,
      chosen: pickBrowser(browsers, prefs.preferredBrowser),
      install: installer.current,
      settings: prefs,
      sessionsWithTabs: service.otherSessionsWithTabs(null),
    };
  }

  async function command(c: BrowserCommand): Promise<unknown> {
    switch (c.cmd) {
      case 'state': return service.state(c.sessionId);
      case 'watch': service.watch(c.sessionId); return true;
      case 'unwatch': service.unwatch(c.sessionId); return true;
      case 'ack': service.ackFrame(c.sessionId); return true;
      case 'answer': return service.answerPrompt(c.sessionId, c.promptId, c.answer, c.note);
      case 'open-window-for-handoff':
        // The person chose to sign in in a real window; the hand-off card stays.
        await service.setWindowOverride(true);
        return true;
      case 'set-show-window': {
        await settings.update({ showWindow: c.show });
        // A waiting sign-in card holds the window shown above the setting, so Hide must end that hold.
        if (!c.show && service.hasWindowOverride()) await service.setWindowOverride(null);
        else if (service.isRunning() && !(await settings.read()).useMyChrome) await service.restart();
        send({ t: 'info-changed' });
        return info();
      }
      case 'info': return info();
      case 'update-settings': {
        const before = await settings.read();
        const after = await settings.update(c.patch);
        // Browser choice and show/hide take effect by restarting.
        const restart = before.useMyChrome !== after.useMyChrome || before.preferredBrowser !== after.preferredBrowser || before.showWindow !== after.showWindow;
        if (restart && service.isRunning()) {
          if (before.useMyChrome !== after.useMyChrome) await service.stop();
          else await service.restart();
        }
        send({ t: 'info-changed' });
        return info();
      }
      case 'remove-site': await settings.removeSite(c.host, c.form === true); send({ t: 'info-changed' }); return info();
      case 'clear-signins': {
        // Signing out of everything removes the profile; stop first, Chrome holds it open.
        const fs = await import('fs');
        // Nothing may start the browser while its folder is being removed.
        await service.withStartsBlocked(() => fs.promises.rm(path.join(rootDir, 'profile'), { recursive: true, force: true, maxRetries: 5 }));
        send({ t: 'info-changed' });
        return info();
      }
      case 'stop': await service.stop(); send({ t: 'info-changed' }); return true;
      case 'close-session':
        await service.closeSession(c.sessionId, c.forget);
        if (c.forget) env.policy.forget(c.sessionId);
        return true;
      case 'download': installer.start(); service.answerDownloadOffers(); return info();
      case 'cancel-download': installer.cancel(); return true;
      case 'open': {
        // The person's own choice of address: a home-network one is granted for this chat without a card; a
        // never-openable one is still refused.
        if (c.dialog?.closeTab) { await service.closeAskingTab(c.sessionId, c.dialog.id); return { ok: true }; }
        if (c.dialog) { service.answerDialog(c.sessionId, c.dialog.id, c.dialog.ok, c.dialog.text); return { ok: true }; }
        if (c.cancelDownload !== undefined) { await service.cancelDownload(c.sessionId, c.cancelDownload); return { ok: true }; }
        if (c.pick) { await service.pickOption(c.sessionId, c.pick.id, c.pick.index); return { ok: true }; }
        if (c.zoom !== undefined) { service.setZoom(c.sessionId, c.zoom === 'auto' ? null : c.zoom / 100); return { ok: true }; }
        if (c.tab) {
          try { await service.personTab(c.sessionId, c.tab, c.index); return { ok: true }; } catch (err) { return { ok: false, error: `That didn't work: ${firstLine(err)}` }; }
        }
        if (c.nav) {
          try { await service.personNav(c.sessionId, c.nav); return { ok: true }; } catch (err) {
            const error = personLoadError(err);
            if (error === null) return { ok: true };
            service.personLoadFailed(c.sessionId);
            return { ok: false, error };
          }
        }
        return openForPerson(env, c.sessionId, c.address ?? '');
      }
      case 'input': service.personInput(c.sessionId, c.event); return true;
      case 'view-size': service.setViewSize(c.sessionId, c.width, c.height, c.phone); return true;
      case 'view-reset': service.resetViewSize(c.sessionId); return true;
      case 'selection': return service.personSelection(c.sessionId);
      case 'capture': return c.picture ? service.personPagePicture(c.sessionId) : service.personPageQuote(c.sessionId);
      case 'check-my-chrome': {
        const r = await findMyChrome();
        return 'error' in r ? { ok: false, message: r.error } : { ok: true, message: 'Chrome is ready. It will ask you to Allow the connection the first time the assistant uses it.' };
      }
    }
  }

  port.on('message', (e) => {
    const m = e.data;
    if (m.t === 'call') {
      const ac = new AbortController();
      calls.set(m.id, ac);
      void runBrowserTool(env, m.tool, m.args, { sessionId: m.sessionId, signal: ac.signal, vision: m.vision, mode: m.mode ?? null })
        .then((value) => send({ t: 'reply', id: m.id, ok: true, value }))
        .finally(() => calls.delete(m.id));
    } else if (m.t === 'cancel') {
      calls.get(m.id)?.abort();
    } else if (m.t === 'cmd') {
      command(m.command)
        .then((value) => send({ t: 'reply', id: m.id, ok: true, value }))
        .catch((err) => send({ t: 'reply', id: m.id, ok: false, error: firstLine(err) }));
    } else if (m.t === 'shutdown') {
      void service.dispose().finally(() => process.exit(0));
    }
  });

  return { service, env };
}

// Electron's utilityProcess gives the forked file a `parentPort` and passes
// argv; under vitest nothing runs at import.
const parentPort = (process as unknown as { parentPort?: HostPort }).parentPort;
if (parentPort && process.argv[2]) {
  // argv[3]: the screens' pixel density (browser-electron.ts); unreadable → the default.
  const ratio = Number(process.argv[3]);
  createBrowserHost(parentPort, process.argv[2], { pixelRatio: ratio >= 1 && ratio <= 2 ? ratio : undefined, downloadsDir: process.argv[4] || undefined });
}
