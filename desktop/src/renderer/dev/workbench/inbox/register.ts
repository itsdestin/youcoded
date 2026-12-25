// `?inboxManager=1` draws the unbuilt parts of the Inbox design around the real page.
import { setInboxExtras } from '../../../components/inbox/inbox-extras';
import { CatchUp, ManagerSide } from './ManagerSide';
import { STOP_WORDS } from './drawing';

export function registerInboxDrawings(): void {
  if (typeof location === 'undefined') return;
  const params = new URLSearchParams(location.search);
  if (!params.get('inbox')) return;
  const manager = params.get('inboxManager') === '1';
  setInboxExtras({ stopWords: (item) => STOP_WORDS[item.id], ...(manager ? { Side: ManagerSide, Above: CatchUp } : {}) });
}
