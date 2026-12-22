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
    { ...home, pinned: true, description: 'A made-up household with simulated lights, music and climate controls.',
      connections: home.connections?.map((c) => c.kind === 'device' ? { ...c, address: 'home.demo.invalid:8123', keyPage: 'http://home.demo.invalid:8123/profile', approved: true, savedKey: true, socketHello: undefined, videoProfile: undefined } : c) },
    { ...money, name: 'Finance', description: 'Fictional demo accounts and synthetic transactions. Changes reset when you reload.', data: { ...(money.data as Record<string, unknown>), demoTitle: 'Finance' } },
  ];
}
