// Public demo copies of the installed pages, not alternate page implementations.
import type { PageDocument, PageFetchResult } from '../../../../shared/pages-types';
import { seedPages } from './pages';

export function seedSitePages(): PageDocument[] {
  // WHY: never mutate MONEY_PAGE or the house's shared seed; screenshot and internal
  // review scenarios must retain their original labels and approval states.
  const pages = structuredClone(seedPages());
  const home = pages.find((p) => p.id === 'page-home')!;
  const money = pages.find((p) => p.id === 'page-money')!;
  return [
    { ...home, pinned: true, description: 'A fictional household with simulated lights, media and climate controls.',
      connections: home.connections?.map((c) => c.kind === 'device' ? { ...c, address: 'home.demo.invalid:8123', keyPage: 'http://home.demo.invalid:8123/profile', approved: true, savedKey: true, videoProfile: undefined } : c) },
    { ...money, name: 'Finance', description: 'Fictional demo accounts and synthetic transactions. Changes reset when you reload.', data: { ...(money.data as Record<string, unknown>), demoTitle: 'Finance' } },
  ];
}

/** Transform only response copies, including JSON nested inside socket envelopes. */
export function siteHomeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    try { if (/^[\[{]/.test(value)) return JSON.stringify(siteHomeValue(JSON.parse(value))); } catch { /* plain display text */ }
    // The demo shows one name for both televisions in the study.
    return value.replace(/Study Samsung TV/g, 'Study TV');
  }
  // WHY: the public demo has no cameras at all, even simulated recordings. Filter
  // both template arrays and the keyed entity dictionaries used by live updates.
  if (Array.isArray(value)) return value.filter((v) => !(v && typeof v === 'object' && /^camera\./.test(String(v.id ?? v.entity_id ?? '')))).map(siteHomeValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !key.startsWith('camera.')).map(([key, v]) => [key, siteHomeValue(v)]));
  return value;
}
export function siteHomeAnswer(answer: PageFetchResult): PageFetchResult {
  return siteHomeValue(answer) as PageFetchResult;
}
