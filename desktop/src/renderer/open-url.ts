import { openTab } from './utils/open-tab';

// One way for screens to open a web address in the person's browser.
// WHY: the iPhone shell only follows <a> links; window.open from a button is silently dropped there (Help rows,
// Donate, marketplace Open were dead buttons). shell.openExternal goes through the host on every platform
// (Electron shell, Android intent, iPhone host call) and falls back to a browser tab on a remote page.
export function openUrl(url: string): void {
  const open = (window as any).claude?.shell?.openExternal;
  if (typeof open === 'function') {
    void Promise.resolve(open(url)).catch(() => { /* benign: a host that refuses the address has nothing more the page can do, same as a dead link */ });
  } else {
    // WHY openTab (merge of master's openUrl with this branch's openTab): the fallback is a new browser tab, and
    // every tab opened from code goes through openTab so the page gets no handle back on the app's tab.
    openTab(url);
  }
}
