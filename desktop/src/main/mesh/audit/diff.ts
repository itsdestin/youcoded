// Compare two audits (see audit.ts) and say, one line per difference, what is not the same on both devices. Pure: reads nothing, prints ids and numbers only.
// WHY an item that was `unstable` counts as a difference: "no quiet wrong answers". A number taken while the app was changing it proves nothing, so it is reported and the run is repeated.
import type { Audit, AuditChat, AuditProject, AuditVersion } from './audit';

interface Difference { kind: 'chat-only-a' | 'chat-only-b' | 'chat-differs' | 'project-only-a' | 'project-only-b' | 'project-differs' | 'unstable' | 'room-differs' | 'disk-behind' | 'repeated-prompt'; id: string; detail: string }
export interface AuditDiff { same: boolean; differences: Difference[] }

const short = (s: string): string => (s.length > 12 ? s.slice(0, 12) : s);
const byKey = <T>(xs: T[], key: (x: T) => string): Map<string, T> => new Map(xs.map((x) => [key(x), x]));

function versionDetail(a: AuditVersion, b: AuditVersion): string | null {
  const bits: string[] = [];
  if (a.lines !== b.lines) bits.push(`${a.lines} lines on A, ${b.lines} on B (${Math.abs(a.lines - b.lines)} ${a.lines > b.lines ? 'missing on B' : 'missing on A'})`);
  else if (a.head !== b.head) bits.push(`same ${a.lines} lines but different content`);
  if (a.convLines !== b.convLines) bits.push(`${a.convLines} messages on A, ${b.convLines} on B`);
  else if (a.convHead !== b.convHead) bits.push('same message count but different messages');
  if (a.damaged !== b.damaged) bits.push(`damaged: A ${a.damaged ?? 'no'}, B ${b.damaged ?? 'no'}`);
  return bits.length ? `version ${short(a.version)}: ${bits.join('; ')}` : null;
}

function chatDiffs(a: AuditChat, b: AuditChat): string[] {
  if (a.chain === b.chain) return [];
  const va = byKey(a.versions, (v) => v.version); const vb = byKey(b.versions, (v) => v.version);
  const out: string[] = [];
  for (const [k, x] of va) { const y = vb.get(k); if (!y) out.push(`version ${short(k)} only on A`); else { const d = versionDetail(x, y); if (d) out.push(d); } }
  for (const k of vb.keys()) if (!va.has(k)) out.push(`version ${short(k)} only on B`);
  return out.length ? out : ['history differs'];
}

function projectDiffs(a: AuditProject, b: AuditProject): string[] {
  const out: string[] = [];
  if (a.error || b.error) out.push(`could not be read: A ${a.error ?? 'ok'}, B ${b.error ?? 'ok'}`);
  if (a.tip !== b.tip) out.push(`history tip differs (A ${a.tip ? short(a.tip) : 'none'}, B ${b.tip ? short(b.tip) : 'none'})`);
  if (!a.error && !b.error && a.tree !== b.tree) out.push(`files differ (A ${a.files} files / ${a.bytes} bytes, B ${b.files} files / ${b.bytes} bytes)`);
  return out;
}

export function diffAudits(a: Audit, b: Audit): AuditDiff {
  const d: Difference[] = [];
  if (a.room !== b.room) d.push({ kind: 'room-differs', id: 'room', detail: `the two devices are not in the same relay room (A ${a.room ? short(a.room) : 'unknown'}, B ${b.room ? short(b.room) : 'unknown'})` });
  const ca = byKey(a.chats, (c) => c.chat); const cb = byKey(b.chats, (c) => c.chat);
  for (const [id, x] of ca) {
    const y = cb.get(id);
    if (!y) { d.push({ kind: 'chat-only-a', id, detail: 'chat is only on A' }); continue; }
    for (const t of chatDiffs(x, y)) d.push({ kind: 'chat-differs', id, detail: t });
  }
  for (const id of cb.keys()) if (!ca.has(id)) d.push({ kind: 'chat-only-b', id, detail: 'chat is only on B' });
  const pa = byKey(a.projects, (p) => p.project); const pb = byKey(b.projects, (p) => p.project);
  for (const [id, x] of pa) {
    const y = pb.get(id);
    if (!y) { d.push({ kind: 'project-only-a', id, detail: 'project is only on A' }); continue; }
    for (const t of projectDiffs(x, y)) d.push({ kind: 'project-differs', id, detail: t });
  }
  for (const id of pb.keys()) if (!pa.has(id)) d.push({ kind: 'project-only-b', id, detail: 'project is only on B' });
  for (const [side, au] of [['A', a], ['B', b]] as const) {
    // WHY: equal stores can still hide a device whose own transcript file is behind the store (run 10)
    for (const c of au.chats) if (c.disk && c.disk.messages < c.disk.mainMessages) d.push({ kind: 'disk-behind', id: c.chat, detail: `on ${side} the app's transcript file has ${c.disk.messages} messages but the chat's newest version has ${c.disk.mainMessages} (${c.disk.mainMessages - c.disk.messages} missing from the file)` });   // WHY messages only (run 14): a missing bookkeeping line is not a lost turn
    // WHY (run 19): equal counts on both devices say nothing about a prompt that one device's file holds twice
    for (const c of au.chats) if (c.disk?.repeated) d.push({ kind: 'repeated-prompt', id: c.chat, detail: `on ${side} the app's transcript file holds ${c.disk.repeated} of the person's prompts more than once` });
    for (const c of au.chats) if (c.unstable) d.push({ kind: 'unstable', id: c.chat, detail: `chat was changing while ${side} was read: run the audit again` });
    for (const p of au.projects) if (p.unstable) d.push({ kind: 'unstable', id: p.project, detail: `project was changing while ${side} was read: run the audit again` });
  }
  return { same: d.length === 0, differences: d };
}

export function summarizeDiff(r: AuditDiff): string {
  if (r.same) return 'The two devices match: every chat and project is on both, with the same lines and files.';
  return [`${r.differences.length} difference${r.differences.length === 1 ? '' : 's'}:`, ...r.differences.map((x) => `- ${x.id.startsWith('room') ? '' : `${x.kind.startsWith('project') ? 'project' : x.kind === 'unstable' ? 'item' : 'chat'} ${x.id}: `}${x.detail}`)].join('\n');
}
