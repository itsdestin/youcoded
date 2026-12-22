// The permission mode the user picked for each native conversation. Without it a resume falls back to the preset's
// default, and a chat set to "Ask first" edits files unasked.
import type { NativeHome } from '../native-home';
import type { NativePermissionMode, WorkingPermissionMode } from '../../shared/permission-types';
import { PerChatValueStore } from './per-chat-value-store';

/** On disk a planning chat also carries the mode Approve goes back to, in the one value. A build
 *  that does not know 'plan:*' falls back to the preset's mode. */
export type SavedPermissionMode = WorkingPermissionMode | `plan:${WorkingPermissionMode}`;

// Narrowest first.
const WORKING: readonly WorkingPermissionMode[] = ['ask', 'auto-edit', 'full-auto'];
const VALID: readonly unknown[] = [...WORKING, ...WORKING.map((m) => `plan:${m}`)];

export function parseSavedMode(saved: SavedPermissionMode): { mode: NativePermissionMode; returnTo: WorkingPermissionMode } {
  return saved.startsWith('plan:')
    ? { mode: 'plan', returnTo: saved.slice('plan:'.length) as WorkingPermissionMode }
    : { mode: saved as WorkingPermissionMode, returnTo: saved as WorkingPermissionMode };
}

export class PermissionModeStore extends PerChatValueStore<SavedPermissionMode> {
  constructor(home: NativeHome) {
    super(home, 'permission-modes.json', 'modes', (v): v is SavedPermissionMode => VALID.includes(v));
  }
}

/** A mode left selected at least this long was chosen; a shorter one was tapped past on the way. */
export const MODE_REST_MS = 1500;

/** Which mode "Approve" goes back to. The chip CYCLES, so the mode right before Plan is often one
 *  the person only tapped past. It is the narrower of the last mode a turn started in (before the
 *  first message: the mode the chat opened in) and the last one they stayed on, so planning can never
 *  end wider than what they had. */
export class PlanReturnMemory {
  private sent = new Map<string, WorkingPermissionMode>();
  private rested = new Map<string, WorkingPermissionMode>();
  private since = new Map<string, number>();

  /** A conversation's opening mode, unless something is already known. It counts as in use: in a new
   *  chat, pausing on Auto edit while tapping round to Plan must not make Approve go there. */
  seed(sessionId: string, mode: WorkingPermissionMode): void {
    if (!this.rested.has(sessionId)) this.rested.set(sessionId, mode);
    if (!this.sent.has(sessionId)) this.sent.set(sessionId, mode);
  }

  /** A mode known to be in use: a turn starting, a resume, an approved plan. */
  used(sessionId: string, mode: NativePermissionMode): void {
    if (mode === 'plan') return;
    this.sent.set(sessionId, mode);
    this.rested.set(sessionId, mode);
  }

  /** The person is moving off `from`. */
  leaving(sessionId: string, from: NativePermissionMode | undefined): void {
    const now = Date.now();
    if (from && from !== 'plan' && now - (this.since.get(sessionId) ?? 0) >= MODE_REST_MS) this.rested.set(sessionId, from);
    this.since.set(sessionId, now);
  }

  returnTo(sessionId: string): WorkingPermissionMode {
    const rested = this.rested.get(sessionId) ?? 'ask';
    const sent = this.sent.get(sessionId) ?? rested;
    return WORKING.indexOf(sent) < WORKING.indexOf(rested) ? sent : rested;
  }
}
