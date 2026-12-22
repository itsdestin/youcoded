import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { preloadJs } from './helpers/preload-vm';


function boot(search: string) {
  const setZoomFactor = vi.fn();
  vm.runInNewContext(preloadJs, {
    exports: {}, process: { env: {}, platform: 'linux' },
    location: { search }, URLSearchParams,
    require: () => ({
      contextBridge: { exposeInMainWorld: vi.fn() },
      ipcRenderer: { on: vi.fn() },
      webFrame: { setZoomFactor },
    }),
  });
  return setZoomFactor;
}

describe('buddy preload zoom', () => {
  it.each(['mascot', 'chat', 'bar'])('pins %s CSS pixels to native DIPs on every document load', (role) => {
    expect(boot(`?mode=buddy-${role}`)).toHaveBeenCalledExactlyOnceWith(1);
    expect(boot(`?mode=buddy-${role}`)).toHaveBeenCalledExactlyOnceWith(1);
  });
  // buddy-overlay is no longer a mode, so it is any other string.
  it.each(['', '?mode=workbench', '?mode=buddy-unknown', '?mode=buddy-overlay', '?other=buddy-mascot'])('leaves ordinary app zoom untouched (%s)', (search) => {
    expect(boot(search)).not.toHaveBeenCalled();
  });
});
