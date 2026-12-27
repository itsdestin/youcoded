import { AUTO_COMPACT_BUSY, type ClaudeControlRequest, type ClaudeControlResult } from '../../shared/claude-control-types';
import { announce } from '../utils/announce';
import { screenInputBlock } from './pty-input-gate';
import { raiseNotice } from './raise-notice';
import { STOP_REFUSED, STOP_UNSURE, commandRefused, commandUnsure } from '../utils/notice-words';
import { onWatchRefused, isWatchedChat } from './watch-state';

/** Says in that chat's strip how a control action ended uncleanly. `raw` goes to the console,
 *  never the screen. The chat's own id: the person may have moved on. */
function reportControlTrouble(sessionId: string, what: '/model' | '/clear' | '/compact' | '/autocompact' | 'Stop', outcome: 'refused' | 'unsure', raw?: unknown): void {
  if (raw !== undefined) console.warn(`[control] ${what} ${outcome}:`, raw);
  const text = what === 'Stop'
    ? (outcome === 'refused' ? STOP_REFUSED : STOP_UNSURE)
    : (outcome === 'refused' ? commandRefused(what) : commandUnsure(what));
  raiseNotice(sessionId, 'warn', what === 'Stop' ? 'stop-unconfirmed' : 'control-unconfirmed', text);
}

/** Only an explicit pre-dispatch unavailability lets a caller use terminal input. */
export async function requestClaudeControl(sessionId: string, request: ClaudeControlRequest): Promise<ClaudeControlResult> {
  const control = window.claude.session.control;
  if (typeof control !== 'function') return { status: 'unavailable' }; // older host/workbench
  try {
    const result = await control(sessionId, request);
    if (result && ['accepted', 'unavailable', 'rejected', 'unknown'].includes(result.status)) return result;
    // A host with no such channel says unsupported, so nothing was dispatched.
    if ((result as unknown as { unsupported?: boolean } | undefined)?.unsupported === true) return { status: 'unavailable' };
  } catch (error) {
    const refused = error as { code?: unknown; channel?: unknown };
    if (refused?.code === 'REMOTE_UNSUPPORTED' && refused.channel === 'session:claude-control') return { status: 'unavailable' };
    // A lost reply is not proof the operation failed.
  }
  return { status: 'unknown', message: 'Claude did not confirm this action. Check the conversation before trying again.' };
}

function routeControl(sessionId: string, request: ClaudeControlRequest, fallback: () => void): void {
  if (typeof window.claude.session.control !== 'function') { fallback(); return; }
  const what = request.kind === 'command' ? (`/${request.command}` as const) : 'Stop';
  void requestClaudeControl(sessionId, request).then(result => {
    if (result.status === 'unavailable') {
      if (request.kind !== 'stop' && screenInputBlock(sessionId)) {
        announce('Claude’s terminal is waiting for an answer. Check it before sending this command.'); return;
      }
      fallback();
    } else if (result.status === 'rejected' || result.status === 'unknown') reportControlTrouble(sessionId, what, result.status === 'rejected' ? 'refused' : 'unsure', result.message);
  }).catch((error) => reportControlTrouble(sessionId, what, 'unsure', error));
}

/** Raw terminal and menu bytes never go through this. */
export function sendClaudeCommand(sessionId: string, text: string, notice?: 'model-switch'): void {
  // A chat another device runs: /fast and /effort go as the closed `mode:set` call (that device types the command itself). Any other raw text would reach no terminal here, so it is refused loudly, never sent into nothing.
  if (isWatchedChat(sessionId)) {
    const m = /^\/(fast|effort)[ \t]+(\S+)\r$/.exec(text);
    const value = m ? (m[1] === 'fast' ? (/^(on|true|1)$/i.test(m[2]) ? 'on' : 'off') : m[2].toLowerCase()) : null;
    if (m && value) {
      void window.claude.mesh?.watchCall?.(sessionId, 'mode:set', { setting: m[1], value }).then((r) => {
        const done = r.ok && (r.result as { status?: string } | null)?.status === 'done';
        if (!done) raiseNotice(sessionId, 'warn', 'control-unconfirmed', commandRefused(`/${m[1]}` as never));
      }).catch(() => raiseNotice(sessionId, 'warn', 'control-unconfirmed', commandUnsure(`/${m[1]}` as never)));
      return;
    }
    if (!/^\/(model|clear|compact)(?:[ \t]+[^\r\n]*)?\r$/.test(text)) { raiseNotice(sessionId, 'warn', 'control-unconfirmed', commandRefused('/command' as never)); return; }
  }
  const match = /^\/(model|clear|compact)(?:[ \t]+([^\r\n]*))?\r$/.exec(text);
  if (!match) { window.claude.session.sendInput(sessionId, text, notice); return; }
  if (match[1] === 'clear' && typeof window.claude.session.queue?.action === 'function') {
    void window.claude.session.queue.action(sessionId,{kind:'clear'}).then(r=>{
      if(r.status==='unavailable')routeControl(sessionId,{kind:'command',command:'clear'},()=>window.claude.session.sendInput(sessionId,text,notice));
      else if(r.status!=='done')reportControlTrouble(sessionId,'/clear',r.status==='rejected'?'refused':'unsure','message'in r?r.message:r.status);
    }).catch((error)=>reportControlTrouble(sessionId,'/clear','unsure',error));
    return;
  }
  const request: ClaudeControlRequest = { kind: 'command', command: match[1] as 'model' | 'clear' | 'compact', ...(match[2] ? { args: match[2] } : {}), ...(notice ? { notice } : {}) };
  routeControl(sessionId, request, () => window.claude.session.sendInput(sessionId, text, notice));
}

/** For every deliberate user Stop. */
export function stopClaudeTurn(sessionId: string): void {
  // Escape, because turn.abort can background a running tool and later resume work (real CLI
  // test). Never a replay after an ambiguous abort.
  if(typeof window.claude.session.queue?.action==='function'){
    void window.claude.session.queue.action(sessionId,{kind:'stop'}).then(r=>{if(r.status==='unavailable')window.claude.session.sendInput(sessionId,'\x1b');else if(r.status!=='done')reportControlTrouble(sessionId,'Stop',r.status==='rejected'?'refused':'unsure','message'in r?r.message:r.status);}).catch((error)=>reportControlTrouble(sessionId,'Stop','unsure',error));
    return;
  }
  window.claude.session.sendInput(sessionId, '\x1b');
}

/** Claude Code saves the size for new chats on the same model too. */
export async function setAutoCompactSize(sessionId: string, size: number): Promise<'done' | 'busy' | 'failed' | 'unsure'> {
  const result = await requestClaudeControl(sessionId, { kind: 'command', command: 'autocompact', args: String(size) });
  if (result.status === 'accepted') return 'done';
  if (result.status === 'unknown') return 'unsure';
  // Claude Code started without the direct channel: type the command.
  if (result.status === 'unavailable' && !screenInputBlock(sessionId)) {
    window.claude.session.sendInput(sessionId, `/autocompact ${size}\r`);
    return 'done';
  }
  return result.status === 'rejected' && result.message === AUTO_COMPACT_BUSY ? 'busy' : 'failed';
}

// ---------------------------------------------------------------- Destin, watching deck W-13, 2026-12-07: full parity
// A stop / retry / continue / "end command" pressed on a chat another device runs has no answer the button waits for, so the main process tells the window when the host did NOT take it.
// Never a quiet nothing: Stop uses the same two strip sentences as a local stop that was not confirmed; the others a plain "did not take that" (placeholder words until the watching notices deck settles them).
const WATCH_CONTROL_NOT_TAKEN = 'The device running this chat did not take that. Try again.';
if (typeof window !== 'undefined') {
  onWatchRefused((sessionId, refused) => {
    if (refused.what === 'stop') reportControlTrouble(sessionId, 'Stop', refused.reason === 'no-answer' ? 'unsure' : 'refused');
    else raiseNotice(sessionId, 'warn', 'watch-control-refused', WATCH_CONTROL_NOT_TAKEN);
  });
}
