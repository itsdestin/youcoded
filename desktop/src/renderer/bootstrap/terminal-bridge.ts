// Puts window.__terminalRegistry in place for the measuring scripts (scripts/perf-lab), which read it
// over CDP. window.claude cannot carry it: contextBridge freezes that object.
import { getAtlasClears, getScreenText, getTerminalModes } from '../hooks/terminal-registry';

const registry = {
  getScreenText,
  getTerminalModes,
  // A getter reads the live counter; a plain property would stay at 0.
  get atlasClears() {
    return getAtlasClears();
  },
};

(window as unknown as { __terminalRegistry?: typeof registry }).__terminalRegistry = registry;
