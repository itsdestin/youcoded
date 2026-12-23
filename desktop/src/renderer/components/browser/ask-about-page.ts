// "Ask about this" and the camera of the Browser panel: put the page into the chat's message box.
// Nothing is sent; the person presses Send.
import { announce, announceFailed } from '../../utils/announce';
import { makeWebRef, WEB_QUOTE_MAX } from '../context-menu/compose-ref';
import { composeInsert, type ComposeInsert } from '../context-menu/compose-insert';

// One at a time per chat and kind: a double press must not add the same thing twice.
const busy = new Set<string>();

async function add(sessionId: string, picture: boolean): Promise<void> {
  const key = `${picture}:${sessionId}`;
  if (busy.has(key)) return;
  busy.add(key);
  try {
    const got = await window.claude.browser.capture(sessionId, picture);
    let insert: ComposeInsert;
    let said = '';
    if (picture) {
      if (!got.path) throw new Error('no picture');
      insert = { sessionId, path: got.path };
    } else {
      const ref = makeWebRef(got.url ?? '', got.text ?? '');
      insert = { sessionId, ref };
      if (ref.cut) said = `Long highlight: only the first ${WEB_QUOTE_MAX.toLocaleString('en-US')} characters were added.`;
      else if (!ref.quote) said = 'Nothing is highlighted, so the page address was added.';
    }
    composeInsert(insert);
    if (said) announce(said, { durationMs: 5000 });
  } catch (err) {
    announceFailed(picture ? 'take a picture of this page' : 'read this page', err);
  } finally {
    busy.delete(key);
  }
}

export const askAboutPage = (sessionId: string) => add(sessionId, false);
export const addPagePicture = (sessionId: string) => add(sessionId, true);
