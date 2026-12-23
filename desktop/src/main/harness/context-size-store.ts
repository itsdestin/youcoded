// The context size (250k / 500k / 1M) each ChatGPT or OpenRouter chat runs at. The global setting is only the default
// for new chats and never resizes an existing one.
import type { NativeHome } from '../native-home';
import { isContextMode, type ContextMode } from '../../shared/context-preferences';
import { PerChatValueStore } from './per-chat-value-store';

export class ContextSizeStore extends PerChatValueStore<ContextMode> {
  constructor(home: NativeHome) { super(home, 'context-sizes.json', 'sizes', isContextMode); }
}
