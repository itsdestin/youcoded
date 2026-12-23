// A stop signal (logout, shutdown, kill, Ctrl+C) means leave now: save and exit. It is not a quit a person can
// answer, so it skips the unsaved-files question and never installs an update. Office and text-file typing has
// recovery copies; a project's context file, unsaved page data and very large text files do not yet.
import { liftGpuCrashLimit } from './quit-gpu-limit';

type Signal = 'SIGTERM' | 'SIGINT' | 'SIGHUP';
interface SignalQuitDeps {
  app: {
    commandLine: { appendSwitch(name: string): void; removeSwitch(name: string): void };
    exit(code: number): void;
    whenReady(): Promise<unknown>;
  };
  /** The app's whole teardown. */
  shutdown(): Promise<void>;
  proc?: Pick<NodeJS.EventEmitter, 'listeners' | 'removeAllListeners' | 'on'>;
}

export function installSignalQuit({ app, shutdown, proc = process }: SignalQuitDeps): void {
  const leave = () => {
    liftGpuCrashLimit(app);
    // app.exit(), not quit(): quit() would ask and could install. Teardown has run by then.
    void shutdown().finally(() => app.exit(0));
  };
  const listen = () => {
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as Signal[]) {
      // WHY all off and on again: Node only takes a signal from the system when its first listener is added.
      const others = proc.listeners(signal).filter((l) => l !== leave) as Array<() => void>;
      proc.removeAllListeners(signal);
      for (const listener of [...others, leave]) proc.on(signal, listener);
    }
  };
  listen();
  // Chromium takes these signals over while the app starts (they would arrive as an ordinary quit); take them back.
  void app.whenReady().then(listen);
}
