// The tab's status dot on a Resume row, for a chat another device runs: read and unread, and red, look the same on every device.
import { SessionDot } from '../header/session-marks';
import { STATUS_LABEL } from '../StatusDot';
import type { MeshChatFact } from '../../../shared/mesh-devices-types';

export function ChatDot({ fact }: { fact: MeshChatFact | undefined }) {
  if (!fact || fact.isThisDevice) return null;
  const color = fact.waits ? 'red' : fact.unread?.kind === 'failure' ? 'amber' : fact.unread ? 'blue' : null;
  if (!color) return null;
  return <span role="img" aria-label={STATUS_LABEL[color]} className="shrink-0 inline-flex"><SessionDot color={color} isActive={false} /></span>;
}
