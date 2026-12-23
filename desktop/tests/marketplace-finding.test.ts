// How a listing is found: topics, the quality bar, the order, and rows that fill themselves.
import { describe, it, expect } from 'vitest';
import { automaticRows, compareBy, isShowcased, topicsOf } from '../src/shared/marketplace-finding';

const entry = (displayName: string, description: string, extra: object = {}) => ({ displayName, description, ...extra });

describe('finding a listing', () => {
  it('says what it does, who it is for, and whether it is for coding', () => {
    expect(topicsOf(entry('Study planner', 'Plan homework and reminders on your calendar'))).toEqual({ jobs: ['Calendar', 'Tasks'], areas: ['School'], coding: false });
    expect(topicsOf(entry('Schema tool', 'Inspect a database', { category: 'database' })).coding).toBe(true);
    // A hand-set label wins over the words.
    expect(topicsOf(entry('Thing', 'Homework', { lifeArea: ['work'] })).areas).toEqual(['Work']);
  });

  it('keeps unchecked, uninstallable or barely described listings below the bar unless picked', () => {
    const good = { description: 'A description long enough to tell what this thing does.', catalog: { scan: { status: 'checked' } } };
    expect(isShowcased(good, true, false)).toBe(true);
    expect(isShowcased(good, false, false)).toBe(false);
    expect(isShowcased({ ...good, catalog: { scan: { status: 'caution' } } }, true, false)).toBe(false);
    expect(isShowcased({ ...good, description: 'short' }, true, false)).toBe(false);
    expect(isShowcased({ description: '' }, false, true)).toBe(true);
  });

  it('puts picks first when recommending, and one happy vote below many', () => {
    const rows = [{ name: 'b', installs: 1 }, { name: 'a', picked: true }, { name: 'c', rating: 1, ratings: 1 }, { name: 'd', rating: 0.95, ratings: 40 }];
    expect([...rows].sort(compareBy('rating')).map((r) => r.name).slice(0, 2)).toEqual(['d', 'c']);
    expect([...rows].sort(compareBy('recommended'))[0].name).toBe('a');
  });

  it('shows a row only when it has enough, and no Popular or New before they mean something', () => {
    const facts = (n: number) => ({ name: `n${n}`, installs: 2, added: '2026-12-20', jobs: [], areas: n < 4 ? ['School' as const] : [], coding: false });
    const rows = automaticRows([0, 1, 2, 3, 4, 5], facts, Date.parse('2026-12-22'));
    expect(rows.map((r) => r.title)).toEqual(['For school']);
  });
});
