/** The only place an outside page may open (tests/outside-links-no-opener.test.ts). `noopener`: it cannot redirect the app's
*  tab; `noreferrer`: it does not learn the app's address. */
export function openTab(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}
