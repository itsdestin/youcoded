/** Open an outside page in a new browser tab: the only place the app may do that (tests/outside-links-no-opener.test.ts).
 *  WHY `noopener`: without it the opened page can send the app's own tab somewhere else, such as a fake sign-in page.
 *  WHY `noreferrer`: in a visiting browser it would also be told the address the app is served at. Our links say both too. */
export function openTab(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}
