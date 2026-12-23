// `__APP_VERSION__` (a Vite define) in one place; guarded because non-Vite builds lack it. This is the renderer's version;
// submitIssue stamps main's, which can differ in a dev instance.
declare const __APP_VERSION__: string;

export const APP_VERSION: string =
  typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '';

/** The ticket's "what are you running" line. */
export function versionLine(platform?: string): string {
  const v = APP_VERSION ? `YouCoded ${APP_VERSION}` : 'YouCoded';
  const p = platform || (typeof navigator !== 'undefined' ? navigator.platform : '');
  return p ? `${v} · ${p}` : v;
}
