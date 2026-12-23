// How a listing is found: what it does, who it is for, whether it is for coding, what browsing shows
// without being asked, and the order. Pure, so the server can use the same words later.

// Two lists, because each answers one question. (Category names are a default Destin has not ruled
// on: change the words here and both menus follow.)
export const JOBS = ['Calendar', 'Tasks', 'Notes', 'Documents', 'Spreadsheets', 'Mail', 'Messaging', 'Browser', 'Money', 'Music', 'Photos & design', 'Coding tools'] as const;
export const AREAS = ['School', 'Work', 'Home', 'Health', 'Fun'] as const;
export type Job = typeof JOBS[number];
export type Area = typeof AREAS[number];

const JOB_WORDS: Record<Job, RegExp> = {
  'Calendar': /\b(calendars?|scheduling|appointments?|meetings?)\b/i,
  'Tasks': /\b(tasks?|to-?dos?|reminders?|kanban|issue track\w*|project management)\b/i,
  'Notes': /\b(notes?|notebooks?|journal\w*|obsidian|notion|memory|knowledge base)\b/i,
  'Documents': /\b(documents?|docx?|pdfs?|writing|word processor|markdown editor|reports?)\b/i,
  'Spreadsheets': /\b(spreadsheets?|excel|xlsx|csv|google sheets)\b/i,
  'Mail': /\b(e-?mails?|gmail|inbox|outlook|newsletters?)\b/i,
  'Messaging': /\b(slack|discord|telegram|whatsapp|imessage|text messages?|chat messages?)\b/i,
  'Browser': /\b(browsers?|web search|scrap\w+|crawl\w*|web pages?)\b/i,
  'Money': /\b(budget\w*|expenses?|invoic\w+|banking|finance|financial|taxes|accounting|investing)\b/i,
  'Music': /\b(music|spotify|songs?|audio|podcasts?)\b/i,
  'Photos & design': /\b(photos?|images?|figma|graphic design|illustrations?|video editing|videos?)\b/i,
  'Coding tools': /\b(code|coding|developers?|git|github|api|sdk|debug\w*|deploy\w*|database|sql|devops|kubernetes|terraform|ci\/cd|lint\w*|compiler|framework)\b/i,
};
const AREA_WORDS: Record<Area, RegExp> = {
  School: /\b(students?|school|study|studying|homework|coursework|classroom|teachers?|citations?|flashcards?|exams?)\b/i,
  Work: /\b(meetings?|business|sales|marketing|crm|clients?|resumes?|cover letters?|workplace|office)\b/i,
  Home: /\b(home|household|recipes?|cooking|garden\w*|family|travel|shopping)\b/i,
  Health: /\b(health|fitness|workouts?|sleep|nutrition|meditation|wellness|medical)\b/i,
  Fun: /\b(games?|gaming|fun|jokes?|stories|story ?telling|music|movies?|hobby|hobbies)\b/i,
};
// The store's own old labels for developer work.
const CODING_CATEGORIES = new Set(['development', 'database', 'monitoring', 'deployment', 'security', 'testing', 'migration']);

export interface Findable {
  displayName: string;
  description?: string;
  tagline?: string;
  category?: string;
  tags?: string[];
  lifeArea?: string[];
  audience?: 'general' | 'developer';
}

export interface Topics { jobs: Job[]; areas: Area[]; coding: boolean }

const cache = new WeakMap<object, Topics>();

export function topicsOf(e: Findable): Topics {
  const hit = cache.get(e);
  if (hit) return hit;
  const text = `${e.displayName} ${e.tagline ?? ''} ${e.description ?? ''} ${(e.tags ?? []).join(' ')}`;
  const jobs = JOBS.filter((j) => JOB_WORDS[j].test(text));
  // A label someone set by hand wins over the words.
  const areas = AREAS.filter((a) => (e.lifeArea?.length ? e.lifeArea.includes(a.toLowerCase()) : AREA_WORDS[a].test(text)));
  const coding = e.audience ? e.audience === 'developer'
    : CODING_CATEGORIES.has(e.category ?? '') || (jobs.includes('Coding tools') && areas.length === 0);
  const out = { jobs, areas, coding };
  cache.set(e, out);
  return out;
}

/** The bar for appearing while browsing; everything else is found by searching or "Show everything".
 *  With few users there are no usage signals yet, so it rests on what needs none. */
export function isShowcased(e: { description?: string; catalog?: { scan: { status: string } } }, installable: boolean, picked: boolean): boolean {
  if (picked) return true;
  // A row from a list without safety facts (old list, offline copy) is not judged by them.
  const status = e.catalog?.scan?.status;
  return installable && (status === undefined || status === 'checked') && (e.description?.trim().length ?? 0) >= 40;
}

export interface Rankable {
  name: string;
  picked?: boolean;
  builtByUs?: boolean;
  checked?: boolean;
  installs?: number;
  rating?: number;
  ratings?: number;
  added?: string;
}
export type SortKey = 'recommended' | 'installs' | 'rating' | 'newest';

// Small numbers are pulled toward the middle, so one happy vote does not outrank many.
const fairRating = (r: Rankable): number => ((r.rating ?? 0) * (r.ratings ?? 0) + 0.6 * 5) / ((r.ratings ?? 0) + 5);
const score = (r: Rankable): number =>
  (r.picked ? 4 : 0) + (r.builtByUs ? 2 : 0) + (r.checked ? 1 : 0) + Math.log10(1 + (r.installs ?? 0)) + (r.ratings ? fairRating(r) * 2 - 1.2 : 0);

export function compareBy(sort: SortKey): (a: Rankable, b: Rankable) => number {
  const byName = (a: Rankable, b: Rankable) => a.name.localeCompare(b.name);
  if (sort === 'installs') return (a, b) => (b.installs ?? 0) - (a.installs ?? 0) || byName(a, b);
  if (sort === 'rating') return (a, b) => Number(!!b.ratings) - Number(!!a.ratings) || fairRating(b) - fairRating(a) || byName(a, b);
  if (sort === 'newest') return (a, b) => (b.added ?? '').localeCompare(a.added ?? '') || byName(a, b);
  return (a, b) => score(b) - score(a) || byName(a, b);
}

export interface BrowseRow<T> { title: string; items: T[] }
const ROW_MIN = 4;
const ROW_MAX = 12;
const NEW_DAYS = 30;
// Below this, "popular" would be a handful of people and means nothing yet.
const POPULAR_INSTALLS = 10;

/** Rows that fill themselves. Each appears only when it has enough to be worth showing. */
export function automaticRows<T>(items: T[], facts: (t: T) => Rankable & Topics, now: number): BrowseRow<T>[] {
  const rows: BrowseRow<T>[] = [];
  const add = (title: string, list: T[]) => { if (list.length >= ROW_MIN) rows.push({ title, items: list.slice(0, ROW_MAX) }); };
  const best = (list: T[]) => [...list].sort((a, b) => compareBy('recommended')(facts(a), facts(b)));
  const popular = [...items].sort((a, b) => compareBy('installs')(facts(a), facts(b)));
  add('Popular', popular.filter((t) => (facts(t).installs ?? 0) >= POPULAR_INSTALLS));
  const recent = items.filter((t) => now - Date.parse(facts(t).added ?? '') < NEW_DAYS * 86_400_000);
  // When most of the list is "new" (a fresh import), the word says nothing.
  if (recent.length * 2 < items.length) add('New', [...recent].sort((a, b) => compareBy('newest')(facts(a), facts(b))));
  add('For school', best(items.filter((t) => facts(t).areas.includes('School'))));
  add('For work', best(items.filter((t) => facts(t).areas.includes('Work'))));
  add('Notes and tasks', best(items.filter((t) => facts(t).jobs.some((j) => j === 'Notes' || j === 'Tasks'))));
  return rows;
}
