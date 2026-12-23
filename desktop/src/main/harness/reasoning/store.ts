// The thinking level each native chat runs at. Nothing saved means Auto: never a guessed level.
import type { NativeHome } from '../../native-home';
import { isChatEffort, type ChatEffort } from '../../../shared/reasoning-types';
import { PerChatValueStore } from '../per-chat-value-store';

export class EffortStore extends PerChatValueStore<ChatEffort> {
  constructor(home: NativeHome) { super(home, 'effort-levels.json', 'efforts', isChatEffort); }
  override get(sessionId: string): ChatEffort { return super.get(sessionId) ?? 'auto'; }
}
