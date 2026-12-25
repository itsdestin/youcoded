// `window.claude.pageShare` for the workbench — pages sharing task 17.
//
// WHY a fake: the real channels need GitHub, the marketplace and the computer's Open and Save windows, none of which a plain
// browser tab has (and nothing here may ever write to GitHub). Every one of the thirteen `pageshare:*` channels answers with a
// realistic sample so each screen can be drawn in each state. The real backend exists (main/ipc/page-sharing.ts), so these
// are NOT listed in mock-only.ts; only the answers are made up.
//
// Which state the practice page starts in: `?shareState=none|link|public|public-changed|link-changed|not-yours` (default none).
// `?shareState=loading` never answers (the loading part's picture); `?shareState=failed` answers with the real failure main gives.
// Notes that came with a page: `?shareNotes=waiting|changed|declined|allowed` (default: none, the person's own page).
// Which pages have an update: `?shareUpdate=plain|changed` makes the practice page "Money" have one.
// Pictures of the undrawn Share states: `?sharePublishFail=<code>` fails only the publish step; `?shareStall=prepare` never finishes
// preparing; `?shareBig=1` makes the copy too large; `?shareEntries=none` gives a page with no entries.
// `?shareInstalls=unknown` answers a public page's install count as null (what the real app answers until the marketplace catalog exists).
// Keep my changes: `?shareKeep=pending` starts with an updated copy waiting for Keep this version / Put back; `?shareKeepFail=1` makes Keep refuse.
// Add a page: `?shareStall=inspect` never finishes looking; `?shareExisting=same-content|older` says the page is already in the library; `?shareAddFail=<code>` fails only the add step.
// The listing page: `?shareListing=none` says the marketplace does not know the page (the screen then opens the web address); the default knows it.
// Asking for a failure: `?shareFail=<code>` makes publish, inspect and add answer with that failure (pictures of the undrawn states).
import type { PageShareBridge, ShareStateAnswer, UpdateChangedEntry } from '../../../shared/page-share-types';

const MONEY = 'page-money';
const LINK = 'https://gist.github.com/destin/4f2a9c61b7e0d3a85c19f2e6';
const LISTING = 'https://youcoded.ai/pages/destin/money';
const NOTES_SAMPLE = 'Bills are listed with their due day. Keep amounts in dollars.\n\nWhen someone says they paid a bill, mark it paid.';
const FAILS: Record<string, string> = {
  NO_GITHUB: 'GitHub is not connected, or its sign-in expired.',
  OFFLINE: 'Could not reach GitHub. Check your connection and try again.',
  TOO_BIG: 'This page is larger than the 20 MB a shared page may be.',
  LINK_GONE: 'That link no longer works. Ask whoever sent it for a new one.',
  LINK_OFFLINE: 'GitHub could not be reached.',
  WRITE_FAILED: 'The page could not be saved into your library.',
  SYNCING: 'Syncing... try again in a moment.',
  REFUSED: 'This page can not be added: it is not a page file.',
};

export function createPageShareMock(search: string = typeof location !== 'undefined' ? location.search : ''): PageShareBridge {
  const q = new URLSearchParams(search);
  const start = q.get('shareState') ?? 'none';
  const fail = q.get('shareFail');
  const publishFail = q.get('sharePublishFail');
  const failure = () => (fail ? { ok: false as const, code: fail, message: FAILS[fail] ?? 'Something went wrong. Try again.' } : null);

  // The practice page's share state, changed by publish so a picture of "after sharing" is real.
  const shared: Record<string, { mode: 'link' | 'public'; url: string; version: number; unpublished: boolean }> = {};
  if (start.startsWith('link')) shared[MONEY] = { mode: 'link', url: LINK, version: 3, unpublished: start === 'link-changed' };
  if (start.startsWith('public')) shared[MONEY] = { mode: 'public', url: LISTING, version: 4, unpublished: start === 'public-changed' };

  let updates: UpdateChangedEntry[] = q.get('shareUpdate') ? [{ pageId: MONEY, contentId: 'sha256:newer', changed: q.get('shareUpdate') === 'changed' }] : [];
  const listeners = new Set<(l: UpdateChangedEntry[]) => void>();
  let n = 0;

  const asked = q.get('shareNotes');
  let notes: 'none' | 'waiting' | 'allowed' | 'declined' = asked === 'changed' ? 'waiting' : asked === 'waiting' || asked === 'allowed' || asked === 'declined' ? asked : 'none';

  return {
    async notes() {
      return { ok: true as const, state: notes, changed: asked === 'changed' && notes === 'waiting', text: notes === 'none' ? '' : NOTES_SAMPLE, hash: notes === 'none' ? '' : 'sha256:sample' };
    },
    async answerNotes(_pageId: string, allow: boolean) { notes = allow ? 'allowed' : 'declined'; return { ok: true as const }; },
    async prepare() {
      if (q.get('shareStall') === 'prepare') return new Promise<never>(() => {});
      return failure() ?? {
        ok: true, prepId: `prep-${++n}`,
        changes: ['Took out your personal details: account names and balances', 'Included the program and its template: 2 files', 'Wrote setup steps for their assistant'],
        notIncluded: [], entries: q.get('shareEntries') === 'none' ? [] : [{ key: 'bills', count: 14 }, { key: 'accounts', count: 3 }, { key: 'note', count: 1, single: true }],
        size: q.get('shareBig') ? 21_000_000 : 48_000, tooBig: !!q.get('shareBig'), largeFiles: [], scan: { blocked: 0, asked: 0 }, askedItems: [],
      };
    },
    async discard() { return { ok: true as const }; },
    async publish(_prepId, who) {
      const f = failure() ?? (publishFail ? { ok: false as const, code: publishFail, message: FAILS[publishFail] ?? 'Something went wrong. Try again.' } : null); if (f) return f;
      if (who === 'private') { shared[MONEY] = { mode: 'link', url: LINK, version: 3, unpublished: false }; return { ok: true, mode: 'private', url: LINK, version: 3, contentId: 'sha256:sample', unchanged: false }; }
      shared[MONEY] = { mode: 'public', url: LISTING, version: 4, unpublished: false };
      return { ok: true, mode: 'public', status: 'live', prUrl: LISTING, listingUrl: LISTING, version: 4, contentId: 'sha256:sample', unchanged: false };
    },
    async packageBytes() { return failure() ?? { ok: true, base64: btoa('sample'), fileName: 'money-v3.page', version: 3 }; },
    async saveFile() { return failure() ?? { ok: true, fileName: 'money-v3.page', version: 3 }; },
    async chooseFile() { return { ok: true, fileToken: `file-${++n}`, fileName: 'money-v3.page' }; },
    async upload() { return failure() ?? { ok: true, fileToken: `file-${++n}` }; },
    async inspect(source) {
      if (q.get('shareStall') === 'inspect') return new Promise<never>(() => {});
      // WHY its own sentence: for a marketplace listing the real inspect says the MARKETPLACE could not be reached (page-inspect.ts), not GitHub.
      if ('listingId' in source && fail === 'LINK_OFFLINE') return { ok: false as const, code: 'LINK_OFFLINE', message: 'The marketplace could not be reached.' };
      const existing = q.get('shareExisting');
      return failure() ?? {
        ok: true, inspectId: `inspect-${++n}`, name: 'Money', description: 'Bills, spending and what is due this week.', version: 3,
        notReviewed: true, author: 'destin',
        connects: [{ id: 'plaid', kind: 'plaid', environment: 'production' }], programs: [{ id: 'bills', file: 'bills.mjs' }], automations: [{ name: 'Morning check' }],
        minApp: '1.3.0', packageId: 'money-4f2a9c', contentId: 'sha256:sample', hasStarterData: true,
        ...(existing ? { existing: { pageId: 'page-money', relation: existing as 'same-content' | 'older' } } : {}),
      };
    },
    async add() { const af = q.get('shareAddFail'); if (af) return { ok: false as const, code: af, message: FAILS[af] ?? 'Something went wrong. Try again.' }; return failure() ?? { ok: true, pageId: 'personal:money-2', slug: 'money-2', packageId: 'money-4f2a9c', notesWithheld: false, automations: { created: [], problems: [] } }; },
    async updates() { return updates; },
    async state(pageId): Promise<ShareStateAnswer> {
      if (start === 'loading') return new Promise<ShareStateAnswer>(() => {});
      if (start === 'failed') return { ok: false, code: 'NO_PAGE', message: 'This page is no longer in your library.' };
      const s = shared[pageId];
      // `?shareState=not-yours`: the practice page came from someone else, so it cannot be shared (the real answer carries `notYours`).
      if (!s) return { ok: true, mode: 'none', unpublished: false, installs: null, ...(start === 'not-yours' && pageId === MONEY ? { notYours: true as const } : {}) };
      return { ok: true, mode: s.mode, url: s.url, version: s.version, installs: s.mode === 'public' && q.get('shareInstalls') !== 'unknown' ? 128 : null, unpublished: s.unpublished };
    },
    // The marketplace's Pages tab: `?pagesMarket=none|failed|empty|offline`.
    async browse() {
      const market = q.get('pagesMarket');
      if (market === 'failed') return { ok: false as const, code: 'OFFLINE', message: 'The marketplace could not be reached.' };
      const sample = (id: string, name: string, description: string, owner: string, installs: number) =>
        ({ id, name, description, owner, version: 1, icon: 'list' as const, installs, connections: [], programs: false });
      return {
        ok: true as const, offline: market === 'offline',
        pages: market === 'none' ? null : market === 'empty' ? [] : [
          sample('money-4f2a9c', 'Money', 'Track your bills, accounts and due dates in one place.', 'samrivera', 128),
          sample('meals-a1', 'Meal planner', 'Plan the week’s meals and build the shopping list.', 'jordanlee', 54),
          sample('habits-b2', 'Habit tracker', 'Tick off what you did today and watch your streaks grow.', 'priyashah', 31),
          sample('reading-c3', 'Reading list', 'Books to read, books finished and what you thought.', 'mayachen', 12),
        ],
      };
    },
    async listing(pageId) {
      if (q.get('shareListing') === 'none' || shared[pageId]?.mode !== 'public') return { ok: true as const, listing: null };
      return {
        ok: true as const,
        listing: {
          id: 'money-4f2a9c', name: 'Money', description: 'Bills, spending and what is due this week.', owner: 'destin', version: shared[pageId]!.version, icon: 'money' as const,
          installs: q.get('shareInstalls') === 'unknown' ? null : 128,
          connections: [{ id: 'plaid', kind: 'plaid' as const, environment: 'production' as const }, { id: 'bills', kind: 'program' as const, file: 'bills.mjs' }],
          programs: true, forkedFrom: 'Budget basics',
        },
      };
    },
    async updateApply(pageId, choice) {
      if (choice === 'later') { return { ok: true }; }
      const f = failure(); if (f) return f;
      updates = updates.filter((u) => u.pageId !== pageId); listeners.forEach((cb) => cb(updates));
      return choice === 'keep-changes' ? { ok: true, chatMessage: 'Bring over what is new in Money and keep my changes.' } : { ok: true, contentId: 'sha256:newer', displayVersion: 4 };
    },
    async keepChanges(_pageId, action) {
      if (action === 'keep' && q.get('shareKeepFail')) return { ok: false as const, code: 'CHECKS_FAILED', message: 'This version cannot be kept yet.', problems: ['a program file was changed'] };
      return action === 'pending' ? { ok: true, pending: q.get('shareKeep') === 'pending' } : action === 'check' ? { ok: true, checks: { ok: true, problems: [], notCarriedOver: [] } } : { ok: true };
    },
    // WHY a plain function back (not a Promise): a registrar's answer is used as a React effect cleanup.
    onUpdateChanged(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
}
