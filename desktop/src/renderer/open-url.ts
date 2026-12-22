import { openTab } from './utils/open-tab';

// One way to open a web address: the iPhone shell drops window.open, so shell.openExternal, else a new tab.
export function openUrl(url: string): void {
  const open = window.claude?.shell?.openExternal;
  if (typeof open === 'function') {
    void Promise.resolve(open(url)).catch(() => { /* benign: a refused address is like a dead link */ });
  } else {
    // openTab: the new tab gets no handle back on the app.
    openTab(url);
  }
}
