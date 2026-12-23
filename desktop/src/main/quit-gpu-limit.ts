// A logout or shutdown signals the drawing helpers along with the app. Chromium cannot restart them then, and after
// three tries ends the whole app ("GPU process isn't usable"), cutting the save-on-quit short and leaving a crash
// report. The switch is read at each failure, so it is on only while a quit is under way.
const SWITCH = 'disable-gpu-process-crash-limit';

interface SwitchApp { commandLine: { appendSwitch(name: string): void; removeSwitch(name: string): void } }

export function liftGpuCrashLimit(app: SwitchApp): void {
  app.commandLine.appendSwitch(SWITCH);
}

/** The quit gate, putting the limit back when it holds the quit (the app stays open). */
export function gateKeepingGpuLimit<A extends unknown[]>(app: SwitchApp, gate: (...args: A) => boolean): (...args: A) => boolean {
  return (...args) => {
    const goOn = gate(...args);
    if (!goOn) app.commandLine.removeSwitch(SWITCH);
    return goOn;
  };
}
