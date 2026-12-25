// `?inboxManager=1` draws the unbuilt parts of the Inbox design around the real page.
import { setInboxExtras } from '../../../components/inbox/inbox-extras';
import { CatchUp, ManagerSide } from './ManagerSide';

export function registerInboxDrawings(): void {
  if (typeof location === 'undefined') return;
  const params = new URLSearchParams(location.search);
  if (!params.get('inbox')) return;
  const manager = params.get('inboxManager') === '1';
  setInboxExtras(manager ? { Side: ManagerSide, Above: CatchUp } : {});
}
