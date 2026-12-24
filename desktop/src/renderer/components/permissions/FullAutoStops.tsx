import type { ReactNode, RefObject } from 'react';
import { PERMISSION_DISPLAY } from '../StatusBar';
import { fullAutoStopCopy, adminStopCopy } from './deny-list-copy';
import { permissionToolName } from '../../../shared/edit-grants';
import type { FloorStop } from '../../../shared/types';

// Every broad permission choice shares this blue.
export const BROAD_ALLOW_COLORS = 'bg-blue-600/60 hover:bg-blue-600/80 text-blue-100';

/**
 * Full auto's exceptional asks. Only the outside-folder grant takes a second confirmation: it
 * widens consent for the whole session.
 */
export function FullAutoStops({ kind, confirmingExternal, toolName, command, floorStop, checkNote, suppressAlwaysAllow, adminOutsideFullAuto, specialistName, folderName,
  commandShownAbove = false, inset = false, responding, focusIdx, buttonsRef, pad, ring, unconfirmedNote, onAllow, onDeny, onAlways,
  onOpenExternal, onBackExternal, onGrantExternal,
}: {
  kind: 'external' | 'budget' | 'danger';
  confirmingExternal: boolean;
  toolName?: string;
  command?: string;
  floorStop?: FloorStop;
  checkNote?: string;
  suppressAlwaysAllow?: boolean;
  /** Outside Full auto the subline must not claim "Full auto still stops here". */
  adminOutsideFullAuto?: boolean;
  /** See PermissionButtons. */
  commandShownAbove?: boolean;
  specialistName?: string;
  folderName?: string;
  /** Popup asks sit inside another card. */
  inset?: boolean;
  responding: boolean;
  focusIdx: number;
  buttonsRef: RefObject<(HTMLButtonElement | null)[]>;
  pad: string;
  ring: string;
  unconfirmedNote: ReactNode;
  onAllow: () => void;
  onDeny: () => void;
  onAlways: () => void;
  onOpenExternal: () => void;
  onBackExternal: () => void;
  onGrantExternal: () => void;
}) {
  const frame = inset ? 'rounded-lg border' : 'border-t';
  const writes = permissionToolName(toolName ?? '') === 'Write';
  // First broad choice blue, final confirmation green.
  if (confirmingExternal) return (
    <div className={`px-3 py-2 space-y-2 ${frame} border-edge bg-inset/30`}>
      <p className="text-xs font-medium text-fg-2">Allow outside edits for this session?</p>
      <p className="text-2xs text-fg-2 leading-relaxed">
        This approves this {writes ? 'write' : 'edit'} and lets the main assistant edit files in all outside folders, not just this one.
        {folderName ? ` The project folder is ${folderName}.` : ''}
        {' '}Specialists stay within their assigned work directories. The allowance ends when this session closes and resets if you resume it. Credential and secret files stay blocked.
      </p>
      <div className="flex items-center gap-2">
        <button disabled={responding} onClick={onBackExternal} className={`px-3 ${pad} text-xs font-medium rounded-lg bg-inset text-fg-2`}>Back</button>
        <button disabled={responding} onClick={onGrantExternal} className={`px-3 ${pad} text-xs font-medium rounded-lg bg-green-400/60 hover:bg-green-400/80 text-green-100`}>{writes ? 'Confirm and write' : 'Confirm and edit'}</button>
      </div>
      {unconfirmedNote}
    </div>
  );

  const fa = PERMISSION_DISPLAY['full-auto'];
  const isEdit = toolName === 'Edit';
  // The check's own reason replaces the built-in wording: "Full auto still stops here" is about the fixed stops.
  const checked = kind === 'danger' && !!checkNote;
  const stop = kind === 'danger' && !checked ? (adminOutsideFullAuto ? adminStopCopy() : fullAutoStopCopy(command, floorStop)) : null;
  const header = checked ? 'Stopped to check with you' : stop?.header ?? (kind === 'budget'
    ? toolName === 'doom_loop' ? 'Stopped before repeating the same action' : 'Stopped at the step limit'
    : `Stopped before ${isEdit ? 'editing' : 'writing'} outside this project`);
  const subline = checked
    ? `${checkNote}${specialistName ? ` Requested by ${specialistName === 'the specialist' ? specialistName : `specialist ${specialistName}`}.` : ''}`
    : stop
    ? specialistName
      ? `Full auto still stops here — ${specialistName === 'the specialist' ? specialistName : `specialist ${specialistName}`} requested this command.${stop.subline === 'Full auto still stops here.' ? '' : ` ${stop.subline.replace(/^Full auto still stops here — this /, 'This ')}`}`
      : stop.subline
    : kind === 'budget'
      ? `Full auto still stops here — ${specialistName ? (specialistName === 'the specialist' ? specialistName : `specialist ${specialistName}`) : 'the assistant'} ${toolName === 'doom_loop' ? 'is repeating the same action' : 'has reached the step limit'}.`
      : 'Full auto still stops here — this file is outside the session’s working folder.';
  const action = kind === 'external' ? 'Approve' : kind === 'budget' ? 'Continue' : 'Run it';
  // Green one-time, red Deny, blue broader.
  const alwaysAllowClass = `px-3 ${pad} text-xs font-medium rounded-lg ${BROAD_ALLOW_COLORS} transition-colors disabled:opacity-50 ${focusIdx === 2 ? ring : ''}`;

  return (
    <div className={`px-3 py-2 space-y-2 ${frame}`} style={{ background: fa.bg, borderColor: fa.border }}>
      <div className="space-y-0.5">
        <p className="text-xs font-medium" style={{ color: fa.color }}>{header}</p>
        <p className="text-2xs text-fg-dim leading-relaxed">{subline}</p>
      </div>
      {/* An admin command shows its exact line before the buttons. */}
      {floorStop === 'admin' && command && !commandShownAbove && (
        <p className="text-2xs leading-relaxed text-fg-2 bg-inset/70 px-2 py-1.5 rounded-sm break-all font-mono">{command}</p>
      )}
      <div className="flex items-center gap-2 flex-wrap">
        <button ref={el => { buttonsRef.current[0] = el; }} disabled={responding} onClick={onAllow} className={`px-3 ${pad} text-xs font-medium rounded-lg bg-green-400/60 hover:bg-green-400/80 text-green-100 transition-colors disabled:opacity-50 ${focusIdx === 0 ? ring : ''}`}>{action}</button>
        <button ref={el => { buttonsRef.current[1] = el; }} disabled={responding} onClick={onDeny} className={`px-3 ${pad} text-xs font-medium rounded-lg bg-red-400/60 hover:bg-red-400/80 text-red-100 transition-colors disabled:opacity-50 ${focusIdx === 1 ? ring : ''}`}>Deny</button>
        {/* A floor beats remembered rules: never offer a grant that cannot silence it. */}
        {kind !== 'budget' && (kind === 'external' || !suppressAlwaysAllow) && <>
          <span aria-hidden="true" className="w-px h-3.5 bg-edge shrink-0" />
          <button ref={el => { buttonsRef.current[2] = el; }} disabled={responding} onClick={kind === 'external' ? onOpenExternal : onAlways} className={alwaysAllowClass}>{kind === 'external' ? 'Allow for this session' : 'Always allow'}</button>
        </>}
      </div>
      {unconfirmedNote}
    </div>
  );
}
