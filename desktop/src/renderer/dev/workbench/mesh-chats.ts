// Practice chats for the Mesh Resume list ("Chats on every device"), for the workbench and `shoot`. The real list is built by main (main/mesh/chat-facts.ts and
// browse-rows.ts); this hands the SAME shape to the same screens, with made-up devices and sizes, one state per `?mesh=chats...` switch:
//   chats        the list: a chat on this computer, on a device that is on, still arriving, on a device that is off, only on a device that is off, and a long-named one
//   chats-flow   the same, with the engine's side played for the saved click paths (the arriving chat finishes two asks after its starting numbers were shown; Continue here makes a chat this device's)
//   chats-versions   the same list, one chat with three other versions
//   chats-project    the same rows, all in the youcoded project (so Projects lists them), led by a built-in-assistant chat whose computer is off
//                    With it: a resume of the search card's chat is refused as "another computer has it"; `&never=1` makes every other computer read as on and never answer; `&moved=1` moves the second open chat away
//   chats-solo   no second device: rows exactly as today (no facts at all)
// Nothing here is loaded by the real app.
import type { PastSession } from '../../../shared/types';
import type { ModelBinding } from '../../../shared/provider-types';
import type { MeshChatFact, MeshContinueResult } from '../../../shared/mesh-devices-types';
import { FIXTURE_BASE } from './fixtures/clock';

export const meshChatsVariant = (): string | null => {
  if (typeof location === 'undefined') return null;
  const v = new URLSearchParams(location.search).get('mesh');
  return v && v.startsWith('chats') ? v : null;
};

const H = 3_600_000;
const MBS = 1_000_000;
const claude = (modelId: string) => ({ modelId, providerType: 'claude-code', providerLabel: 'Claude Code' });
const fact = (id: string, o: Partial<MeshChatFact>): MeshChatFact => ({
  chatId: `claude-code:${id}`, sessionId: id, title: null, cwd: null, lastUsedMs: null, model: null, runtime: 'claude-code',
  device: 'desktop', deviceName: 'Desktop', isThisDevice: false, deviceOnline: true, contents: 'here', bytesHere: 0, bytesTotal: null, heldOn: null, ...o,
});
const row = (id: string, name: string, project: string, agoMs: number, f: Partial<MeshChatFact>, extra: Partial<PastSession> = {}): PastSession => ({
  sessionId: id, name, projectSlug: project, projectPath: `/home/destin/${project}`, lastModified: FIXTURE_BASE - agoMs, size: 4300, provider: 'claude',
  lastUsedModel: claude('claude-sonnet-4-6'), ...extra,
  mesh: fact(id, { title: name, cwd: `/home/destin/${project}`, lastUsedMs: FIXTURE_BASE - agoMs, transcriptHere: true, ...f }),
});

const VERSIONS = [
  { version: 'bb', deviceName: 'Desktop', updatedMs: FIXTURE_BASE - 48 * H },
  { version: 'cc', deviceName: 'Phone', updatedMs: FIXTURE_BASE - 96 * H },
  { version: 'dd', deviceName: 'Living room Mac mini', updatedMs: FIXTURE_BASE - 200 * H },
];

const param = (k: string): boolean => typeof location !== 'undefined' && new URLSearchParams(location.search).has(k);
export const neverAnswers = (): boolean => param('never');
export const movesAway = (): boolean => meshChatsVariant() === 'chats-project' && param('moved');
// the search card's chat (fixtures/chatsearch.ts), which another computer has in this variant
const ELSEWHERE = 'a3f2aaaa-1111-4111-8111-111111111111';
export const elsewhereChatOf = (sessionId: string | undefined): string | null => (meshChatsVariant() === 'chats-project' && sessionId === ELSEWHERE ? `claude-code:${ELSEWHERE}` : null);

/** The facts of the practice chats, as `mesh.chats()` answers them. `asks` counts how many times the arriving chat has been asked about (the flow variant moves it on). */
let asks = 0;
export function meshChatsPast(variant: string): PastSession[] {
  if (variant === 'chats-solo') return [];
  // WHY the flow variant counts an ask only once the starting numbers have been on the page (found when the saved click path failed on a slow machine): it used to move on with every ask, and how many asks happen
  // before the card is opened depends on the wall clock (the list's two-second ask) and on every other caller of mesh.chats(), so a slow run opened the card on an already-arrived chat and found no download line.
  // Now the engine "downloads" only after the line has been seen at an ask, so the path is the same on every machine.
  const left = variant === 'chats-flow' ? Math.min(30_100_000, 12_400_000 + asks * 9_000_000) : 12_400_000;
  const rows = [
    row('wb-mc-0', 'fix chat scroll stick', 'youcoded', 20 * 60_000, { isThisDevice: true, deviceName: 'Laptop', device: 'self' }, { tags: ['tag_bug'], lastUsedModel: claude('claude-opus-5') }),
    // also continued differently on another device (the second-version button); `chats-versions` gives it three
    row('wb-mc-1', 'theme contrast pass', 'wecoded-themes', 1 * H, { secondVersions: VERSIONS.slice(0, variant === 'chats-versions' ? 3 : 1) }),
    row('wb-mc-2', 'sync health primary system', 'notes', 2 * H, { contents: left >= 30_100_000 ? 'here' : 'arriving', bytesHere: left, bytesTotal: 30_100_000 }, { size: 30_100_000 }),
    row('wb-mc-3', 'ask-about-this reference UX', 'themes', 4 * H, { device: 'phone', deviceName: 'Phone', deviceOnline: false }, { tags: ['tag_idea', 'tag_work'] }),
    row('wb-mc-4', 'weekly budget review', 'finances', 6 * H, { device: 'phone', deviceName: 'Phone', deviceOnline: false, contents: 'away', heldOn: 'Phone', transcriptHere: false }, { size: 9 * MBS }),
    row('wb-mc-5', 'ship the quarterly report', 'quarterly-planning-and-reporting-archive', 8 * H, { device: 'mini', deviceName: 'Living room Mac mini', deviceOnline: false }),
  ];
  const patch = (id: string, o: Partial<MeshChatFact>) => rows.map((r) => (r.sessionId === id && r.mesh ? { ...r, mesh: { ...r.mesh, ...o } } : r));
  if (variant === 'chats-trouble') return patch('wb-mc-0', { syncStopped: true }).map((r) => (r.sessionId === 'wb-mc-1' && r.mesh ? { ...r, mesh: { ...r.mesh, unreadable: ['older'] } } : r));
  if (variant === 'chats-unsettled') return patch('wb-mc-3', { needsContinue: 'unsettled' });
  // `chats-elsewhere`: a device with no chat of its own, just paired with one that has some
  if (variant === 'chats-elsewhere') return rows.filter((r) => !r.mesh!.isThisDevice);
  // `&notAvailable`: the chats' projects are not on this device, so each row also carries "(Not Available)" where space is short
  if (param('notAvailable')) return rows.map((r, i) => ({ ...r, missingProject: true, projectPath: i % 2 ? '/home/destin/Trip planning' : r.projectPath }));
  if (variant === 'chats-removed') return patch('wb-mc-3', { needsContinue: 'removed' });
  if (variant !== 'chats-project') return rows;
  const off = row('wb-mc-6', 'plan the release notes', 'youcoded', 10 * 60_000, { chatId: 'native:wb-mc-6', runtime: 'native', device: 'phone', deviceName: 'Phone', deviceOnline: false }, { provider: 'native', lastUsedModel: undefined });
  return [off, ...rows].map((r) => (neverAnswers() && r.mesh && !r.mesh.isThisDevice ? { ...r, mesh: { ...r.mesh, deviceOnline: true } } : r)).map((r) => ({ ...r, projectSlug: 'youcoded', projectPath: '/home/destin/youcoded-dev/youcoded', mesh: r.mesh && { ...r.mesh, cwd: '/home/destin/youcoded-dev/youcoded' } }));
}
/** Rows with the practice facts, as the engine would answer `mesh.chats()` after `asks` asks. */
export function meshChatsFacts(variant: string): MeshChatFact[] {
  if (variant === 'chats-flow') { if (asks > 0 || (typeof document !== 'undefined' && (document.body?.textContent ?? '').includes('12.4 / 30.1 MB'))) asks += 1; } else asks += 1;
  const facts = meshChatsPast(variant).map((r) => r.mesh as MeshChatFact);
  if (variant === 'chats-project') facts.push(fact(ELSEWHERE, { title: 'Permission ask timeout', deviceName: 'Phone', device: 'phone', deviceOnline: false, transcriptHere: true }));
  return neverAnswers() ? facts.map((f) => (f.isThisDevice ? f : { ...f, deviceOnline: true })) : facts;
}
/** "Continue here" in the workbench: the chat becomes this device's. */
export function meshChatsContinue(variant: string, chatId: string, binding?: ModelBinding): MeshContinueResult {
  const sessionId = chatId.slice(chatId.indexOf(':') + 1);
  // as the real answer does: where to resume it, with the model that was picked
  return variant === 'chats-project' && binding ? { ok: true, sessionId, resume: { projectSlug: 'youcoded', projectPath: '/home/destin/youcoded-dev/youcoded', provider: 'native', model: null, binding } } : { ok: true, sessionId };
}
