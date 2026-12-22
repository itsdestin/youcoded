// Workbench only: DRAWN OPTIONS for the "manager for your chats" design round
// (youcoded-dev docs/active/design/2026-12-21-manager-chat/). An Inbox page listing the chats that
// need the person, drawn three ways by `?managerInbox=light|question|brief`, and `beside`: the question form making
// room for the page's chat, which is the manager.
//
// WHY a page and not app chrome: Destin picked "A page, on new abilities" (manager-chat Q-1). Kit
// classes only, as the page-builder skill tells an author. Every chat here is made up, and no button
// does anything: the abilities it would need do not exist yet.
import type { PageDocument } from '../../../../shared/pages-types';

export type InboxVariant = 'light' | 'question' | 'brief' | 'beside';

interface Item {
  chat: string; project: string; waited: string;
  /** Status word and its hue: red = halted until answered, amber = may need a look (card #232's meanings). */
  status: string; hue: 'danger' | 'warning' | 'info';
  ask: string; why: string; suggests?: string; actions: string[]; /** The last action deletes something: red, never the filled default. */ removes?: true;
}
const ITEMS: Item[] = [
  { chat: 'Sign-up page', project: 'Garden planner', waited: '12 min', status: 'Needs your answer', hue: 'danger',
    ask: 'Should the sign-up page ask for a phone number?',
    why: 'The page is built. Only this question is holding it up.',
    suggests: 'Leave it out. Fewer boxes means more people finish signing up.',
    actions: ['Ask for it', 'Leave it out'] },
  { chat: 'Tidy photo library', project: 'Photo sorter', waited: '35 min', status: 'Needs permission', hue: 'danger',
    ask: 'Delete 214 duplicate photos?',
    why: 'Each one has an identical copy that stays.',
    actions: ['Don\'t allow', 'Allow'], removes: true },
  { chat: 'Monthly report', project: 'Budget', waited: '2 hr', status: 'Stopped', hue: 'warning',
    ask: 'This chat stopped partway through.',
    why: 'Its last step was adding up November. Nothing has happened since.',
    actions: ['Restart'] },
  { chat: 'December issue', project: 'Newsletter', waited: '3 hr', status: 'Ready to look at', hue: 'info',
    ask: 'The December issue is ready for you to read.',
    why: 'A tester tried 6 things you asked for. All 6 worked.',
    actions: ['See it'] },
];
const WORKING = [['Faster photo search', 'Photo sorter'], ['Plant reminders', 'Garden planner'], ['Recipe import', 'Cookbook']];

function item(i: Item, v: InboxVariant): string {
  const open = '<button class="yc-button yc-button--sm yc-button--ghost">Open chat</button>';
  const acts = i.actions.map((a, n) => `<button class="yc-button yc-button--sm${n === i.actions.length - 1 ? (i.removes ? ' yc-button--danger' : ' yc-button--primary') : ''}">${a}</button>`).join('');
  const head = `<div class="yc-row yc-row--between"><div class="who"><b>${i.chat}</b><span class="yc-muted yc-small">${i.project} · ${i.waited}</span></div>
    <span class="yc-status yc-status--${i.hue} yc-status--dot">${i.status}</span></div>`;
  if (v === 'light') return `<div class="yc-card slim"><div class="yc-row yc-row--between"><div class="who"><b>${i.chat}</b><span class="yc-muted yc-small">${i.project} · ${i.waited}</span></div>
    <div class="yc-row"><span class="yc-status yc-status--${i.hue} yc-status--dot">${i.status}</span>${open}</div></div></div>`;
  const more = v === 'brief'
    ? `<div class="yc-box facts"><div><span class="yc-muted">Background</span><span>${i.why}</span></div>${i.suggests ? `<div><span class="yc-muted">It suggests</span><span>${i.suggests}</span></div>` : ''}</div>` : '';
  return `<div class="yc-card yc-stack">${head}<div class="ask">${i.ask}</div>${more}<div class="yc-row yc-row--between">${open}<div class="yc-row">${acts}</div></div></div>`;
}

function html(v: InboxVariant): string {
  // Beside the manager, the two chats it has just dealt with (fixtures/bubbles/manager-cc.jsonl) are working again.
  const dealt = (i: Item) => v === 'beside' && (i.chat === 'Sign-up page' || i.chat === 'Monthly report');
  const items = ITEMS.filter((i) => !dealt(i));
  const working = [...ITEMS.filter(dealt).map((i) => [i.chat, i.project]), ...WORKING];
  return `<!doctype html><html><head><meta charset="utf-8"><title>Inbox</title><style>
  .yc-page { max-width: ${v === 'beside' ? '580px; margin-left: 0' : '720px'}; }
  .who { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .who b { font-size: 13px; font-weight: 500; }
  .ask { font-size: 15px; }
  .yc-stack.items { gap: 12px; }
  .yc-card.yc-stack { gap: 10px; }
  .facts { display: flex; flex-direction: column; gap: 6px; font-size: 13px; }
  .facts > div { display: grid; grid-template-columns: 88px 1fr; gap: 8px; }
  .work > div { display: flex; justify-content: space-between; padding: 6px 0; font-size: 13px; }
</style></head><body><div class="yc-page yc-stack" style="gap:20px">
  <section class="yc-stack items"><h2 class="yc-title">Needs you</h2>${items.map((i) => item(i, v)).join('')}</section>
  <section class="yc-stack items"><h2 class="yc-title">Working</h2><div class="yc-card work">${working.map(([c, p]) => `<div><span>${c}</span><span class="yc-muted">${p}</span></div>`).join('')}</div></section>
</div></body></html>`;
}

export function managerInboxPage(v: string): PageDocument {
  const variant: InboxVariant = v === 'light' || v === 'brief' || v === 'beside' ? v : 'question';
  return {
    id: 'page-inbox', name: 'Inbox', description: 'The chats that need you.', icon: 'list',
    home: { kind: 'personal' }, pinned: false, updatedAt: '2026-12-21T09:00:00.000Z', htmlStamp: 1797840000000,
    html: html(variant), data: null,
  };
}
