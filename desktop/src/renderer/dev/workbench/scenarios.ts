import type { SessionInfo } from '../../../shared/types';
import type { TagRecord } from '../../../shared/tags';
import type { StoredProject } from '../../../shared/permission-types';
import type { FlagName } from '../../components/resume-browser-filters';
import { FIXTURE_BASE } from './fixtures/clock';
import { meshChatsPast, meshChatsVariant } from './mesh-chats';
import { sessions, siteSessions, studentSessions } from './fixtures/sessions';
import { permissions as seedPermissions, stressPermissions } from './fixtures/permissions';
import { providers as seedProviders, catalog as seedCatalog, type ProviderRow, type CatalogRow } from './fixtures/providers';
import { tags as seedTags, studentTags } from './fixtures/tags';
import { defaults as seedDefaults, type MockDefaults } from './fixtures/defaults';

export type ScenarioId =
  | 'default' | 'empty' | 'no-providers' | 'refused' | 'stress'
  // Status-bar scenarios, one session each; totals are STATUSBAR_TOTALS_OVERRIDE in seed-chat.ts.
  | 'statusbar-cc' | 'statusbar-local' | 'statusbar-metered' | 'statusbar-unpriced' | 'statusbar-delegated'
  | 'usage-large-change'
  | 'site'
  // A cold start after a crash: nothing open, four conversations to reopen.
  | 'welcome-back'
  // Past conversations, nothing open or to reopen: the welcome page's New + Resume buttons.
  | 'returning';

export const SCENARIO_IDS: readonly ScenarioId[] = [
  'default', 'empty', 'no-providers', 'refused', 'stress',
  'statusbar-cc', 'statusbar-local', 'statusbar-metered', 'statusbar-unpriced', 'statusbar-delegated', 'usage-large-change',
  'site', 'welcome-back', 'returning',
];

/** Hand-kept copy of ResumeBrowser.tsx's unexported `PastSession`. */
interface PastSession {
  sessionId: string;
  name: string;
  projectSlug: string;
  projectPath: string;
  lastModified: number;
  size: number;
  flags?: Partial<Record<FlagName, boolean>>;
  tags?: string[];
  note?: string;
  provider?: string;
  harnessId?: string;
  /** Project folder is not on this device — Resume is disabled. */
  missingProject?: boolean;
  /** Folder is here but the transcript hasn't synced yet — also disabled. */
  notSyncedYet?: boolean;
  lastUsedModel?: { modelId: string; providerType: string; providerLabel: string };
}

/** Meta for LIVE sessions (session.getMeta), a different id space from `past`; writers mirror into a
 * matching past row. */
export interface MockSessionMeta {
  tags: string[];
  note: string;
  flags: Record<string, boolean>;
}

export interface MockState {
  sessions: SessionInfo[];
  past: PastSession[];
  meta: Record<string, MockSessionMeta>;
  providers: ProviderRow[];
  catalog: CatalogRow[];
  tags: TagRecord[];
  defaults: MockDefaults;
  permissions: StoredProject[];
  /** Ids open at the last shutdown (session.reopenList). */
  reopen: string[];
}

const PROJECTS = [
  ['/home/destin/youcoded-dev/youcoded', 'youcoded'],
  ['/home/destin/youcoded-dev/wecoded-themes', 'wecoded-themes'],
  ['/home/destin/youcoded-dev/wecoded-marketplace', 'wecoded-marketplace'],
] as const;

// Fixed, not Date.now(), so "2 minutes ago" groupings are reproducible.
const T0 = FIXTURE_BASE;

function past(i: number, name: string, extra: Partial<PastSession> = {}): PastSession {
  const [path, slug] = PROJECTS[i % PROJECTS.length];
  return {
    sessionId: `wb-past-${i}`,
    name,
    projectSlug: slug,
    projectPath: path,
    lastModified: T0 - i * 3_600_000,
    size: 4096 + i * 137,
    ...extra,
  };
}

// `lastUsedModel` is absent on some rows on purpose: a transcript may record no model. Row 3 stays bare.
// Row 0 is the Claude Code case (providerType 'claude-code').
function defaultPast(): PastSession[] {
  return [
    past(0, 'fix chat scroll stick', {
      flags: { priority: true },
      tags: ['tag_bug'],
      lastUsedModel: { modelId: 'claude-opus-5', providerType: 'claude-code', providerLabel: 'Claude Code' },
    }),
    past(1, 'theme contrast pass', {
      provider: 'native',
      harnessId: 'coder',
      lastUsedModel: { modelId: 'gpt-5.6-sol', providerType: 'openrouter', providerLabel: 'OpenRouter' },
    }),
    past(2, 'sync health primary system', {
      note: 'blocked on the gh dead-end',
      provider: 'native',
      lastUsedModel: { modelId: 'qwen3-coder-30b-a3b-instruct', providerType: 'local-engine', providerLabel: 'Local' },
    }),
    past(3, 'menu internals tranche 3', { flags: { complete: true }, tags: ['tag_work'] }),
    past(4, 'ask-about-this reference UX', {
      tags: ['tag_idea', 'tag_work'],
      provider: 'native',
      lastUsedModel: { modelId: 'claude-sonnet-4-6', providerType: 'anthropic', providerLabel: 'Anthropic' },
    }),
  ];
}

// Many rows, long names, missing fields and both disabled states. `?stressRows=N` overrides the count (220).
export function stressRowCount(): number {
  // `location` is absent under node tests.
  if (typeof location === 'undefined') return 220;
  const raw = Number(new URLSearchParams(location.search).get('stressRows'));
  return Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 20000) : 220;
}

function stressPast(): PastSession[] {
  return Array.from({ length: stressRowCount() }, (_, i) => {
    const extra: Partial<PastSession> = {};
    if (i % 5 === 0) extra.tags = ['tag_work', 'tag_bug', 'tag_idea'];
    if (i % 11 === 0) extra.missingProject = true;
    // `?notAvailable=1` (photo screens "chat/resume#stress-not-available"): the first rows are chats whose project is not on this device, with long folder names, so the "(Not Available)" mark can be seen where space is short
    if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('notAvailable') && i < 6) {
      // D2: short names (projT, projT4, projT6 as seen live) and very long ones, each with the mark, size and age
      extra.missingProject = true; delete extra.notSyncedYet;
      extra.projectPath = i === 1 ? '/home/x/projT' : i === 4 ? '/home/x/projT4' : i === 5 ? '/home/x/projT6' : '/home/x/a-rather-long-project-folder-name-for-a-narrow-row';
    }
    if (i % 13 === 0) extra.notSyncedYet = true;
    if (i % 7 === 0) extra.note = 'a note long enough to wrap past the row it belongs to, which is the point';
    if (i % 4 === 0) extra.provider = 'native';
    // Long model ids stress the card's bottom line.
    if (i % 4 === 0) extra.lastUsedModel = i % 8 === 0
      ? { modelId: 'qwen3-coder-30b-a3b-instruct-1m', providerType: 'local-engine', providerLabel: 'Local' }
      : { modelId: 'gpt-5.6-sol', providerType: 'openrouter', providerLabel: 'OpenRouter' };
    return past(
      i,
      i % 3 === 0
        ? `refactor the transcript watcher byte-offset reader and its eight downstream consumers (${i})`
        : `session ${i}`,
      extra,
    );
  });
}

// Generated model rows for long picker lists. Every label contains "a", which the sweep types.
function stressCatalog(): CatalogRow[] {
  const families = ['Atlas', 'Aurora', 'Nova Alpha', 'Galaxy', 'Panda', 'Llama Variant'];
  return Array.from({ length: stressRowCount() }, (_, i) => ({
    id: `stress/${families[i % families.length].toLowerCase().replace(/ /g, '-')}-${i}`,
    providerId: 'pv-openrouter',
    label: `${families[i % families.length]} ${i}`,
  }));
}

// Two short past rows for the landing page.
function sitePast(): PastSession[] {
  return [
    past(0, 'draft the club newsletter', {
      provider: 'native',
      lastUsedModel: { modelId: 'qwen3-coder-30b-a3b-instruct', providerType: 'local-engine', providerLabel: 'Local' },
    }),
    past(1, 'compare two laptops', { tags: ['tag_work'] }),
  ];
}

// The student's Resume list. Dates are relative to NOW (fixed dates read as an abandoned app). Exactly one
// row matches "econ", which the promo types.
function studentPast(): PastSession[] {
  const now = Date.now();
  const HOUR = 3_600_000, DAY = 24 * HOUR;
  const row = (i: number, name: string, folder: string, ago: number, extra: Partial<PastSession> = {}): PastSession => ({
    ...past(i, name, extra),
    projectSlug: folder.split('/').pop()!,
    projectPath: folder,
    lastModified: now - ago,
  });
  return [
    row(0, 'econ midterm brief', '/home/you/School/Econ 201', 2 * HOUR, { tags: ['tag_econ'] }),
    row(1, 'club budget spreadsheet', '/home/you/Robotics Club', 1 * DAY, {
      tags: ['tag_club'],
      note: 'send to Maya before Friday',
      provider: 'native',
      lastUsedModel: { modelId: 'qwen3-coder-30b-a3b-instruct', providerType: 'local-engine', providerLabel: 'Local' },
    }),
    row(2, 'bio lab report outline', '/home/you/School/Bio 110', 3 * DAY, { flags: { complete: true } }),
    row(3, 'internship search', '/home/you/Job hunt', 6 * DAY, {
      tags: ['tag_jobhunt'],
      provider: 'native',
      lastUsedModel: { modelId: 'claude-sonnet-4-6', providerType: 'anthropic', providerLabel: 'Anthropic' },
    }),
    row(4, 'week plan', '/home/you/Documents', 12 * DAY, {}),
  ];
}

/** Fresh factories each call, so stores never share arrays. */
function siteParam(name: 'title' | 'model' | 'student'): string | null {
  if (typeof location === 'undefined') return null;   // node tests import this
  return new URLSearchParams(location.search).get(name);
}

export function seed(scenario: ScenarioId): MockState {
  const base: MockState = {
    sessions: sessions(),
    // WHY: the Mesh Resume list's practice chats (mesh-chats.ts) on `?mesh=chats...`; the plain list otherwise.
    past: (() => { const v = meshChatsVariant(); const m = v ? meshChatsPast(v) : []; return m.length ? m : defaultPast(); })(),
    // One session starts with a tag and Priority so the chip and close prompt have content.
    meta: {
      'wb-1': { tags: ['tag_work'], note: '', flags: { priority: true } },
      'wb-3': { tags: ['tag_bug', 'tag_idea'], note: '', flags: {} },
      'wb-5': { tags: [], note: 'check the openrouter key before resuming', flags: {} },
    },
    providers: seedProviders(),
    catalog: seedCatalog(),
    tags: seedTags(),
    // `?skipUnlocked=1`: the Settings unlock is on, so the new-chat form offers Skip permissions.
    defaults: { ...seedDefaults(), ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('skipUnlocked') === '1' ? { skipPermissions: true } : {}),
      // `?startOn=claude`: Claude Code was picked for new chats; unset, they open on a model that can run.
      ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('startOn') === 'claude' ? { startModel: { runtime: 'claude' as const, alias: 'sonnet' } } : {}) },
    permissions: seedPermissions(),
    reopen: [],
  };
  switch (scenario) {
    case 'empty':
      return { ...base, sessions: [], past: [], tags: [], permissions: [] };
    case 'no-providers':
      return { ...base, providers: base.providers.map((p) => ({ ...p, ready: false })), catalog: [] };
    case 'stress':
      // Stress grows the catalog so the model picker's list cost shows.
      return { ...base, past: stressPast(), permissions: stressPermissions(), catalog: [...base.catalog, ...stressCatalog()] };
    case 'site':
      // Landing page: one native session and two past rows. `?title=` renames the session; `&student=1` gives
      // five student sessions, their Resume list, tags and marks.
      if (siteParam('student') === '1') {
        return {
          ...base,
          sessions: studentSessions(),
          past: studentPast(),
          tags: studentTags(),
          meta: {
            'site-2': { tags: ['tag_econ'], note: '', flags: { priority: true } },
            'site-3': { tags: ['tag_club'], note: 'send to Maya before Friday', flags: {} },
            'site-5': { tags: ['tag_jobhunt'], note: '', flags: {} },
          },
        };
      }
      return { ...base, sessions: siteSessions().map((r) => ({ ...r, name: siteParam('title') ?? r.name, model: siteParam('model') ?? r.model })), past: sitePast(), meta: {} };
    // ONE session. `sessions()` lists wb-1 (Claude Code) then wb-2 (native), and App picks `list[0]`.
    // Native totals are applied to wb-2 in seed-chat.ts.
    case 'statusbar-cc':
      return { ...base, sessions: base.sessions.filter((s) => s.id === 'wb-1') };
    case 'statusbar-local':
    case 'statusbar-metered':
    case 'statusbar-unpriced':
    case 'statusbar-delegated':
    case 'usage-large-change':
      return { ...base, sessions: base.sessions.filter((s) => s.id === 'wb-2') };
    case 'welcome-back':
      // Rows 0–2 and 4: reuse-the-model and model-not-here cases. Row 3 was closed, not crashed. Row 2's local
      // model is NOT installed: the "pick a model first" case.
      return {
        ...base,
        sessions: [],
        past: base.past.map((r) =>
          r.sessionId === 'wb-past-1' ? { ...r, lastUsedModel: { modelId: 'gpt-5.6-sol', providerType: 'chatgpt', providerLabel: 'ChatGPT Plan' } }
          : r.sessionId === 'wb-past-4' ? { ...r, lastUsedModel: { modelId: 'anthropic/claude-sonnet-4-6', providerType: 'openrouter', providerLabel: 'OpenRouter' } }
          : r),
        reopen: ['wb-past-0', 'wb-past-1', 'wb-past-2', 'wb-past-4'],
      };
    case 'returning':
      return { ...base, sessions: [] };
    case 'refused':
    case 'default':
    default:
      return base;
  }
}
