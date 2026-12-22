// The permission mode the user picked for each native conversation. Without it a resume falls back to the preset's
// default, and a chat set to "Ask first" edits files unasked.
import type { NativeHome } from '../native-home';
import type { NativePermissionMode } from '../../shared/permission-types';
import { PerChatValueStore } from './per-chat-value-store';

const VALID: readonly unknown[] = ['ask', 'auto-edit', 'full-auto'];

export class PermissionModeStore extends PerChatValueStore<NativePermissionMode> {
  constructor(home: NativeHome) {
    super(home, 'permission-modes.json', 'modes', (v): v is NativePermissionMode => VALID.includes(v));
  }
}
