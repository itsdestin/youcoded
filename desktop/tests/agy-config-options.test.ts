import { describe, expect, it } from 'vitest';
import { levelsFromComposite, parseConfigOptions } from '../src/main/agy/config-options';

// agy's configOptions as measured live 2026-12-14 (see 05-answers-and-phase0.md §10).
const model = { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [
  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' }] };
const level = { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [
  { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] };

describe('parseConfigOptions', () => {
  it('reads the model family list, the current family, the levels and the current level', () => {
    expect(parseConfigOptions([model, level, { id: 'mode', category: 'mode' }])).toEqual({
      model: 'gemini-4-neon', modelOptions: model.options, levels: level.options, level: 'high', modes: [],
    });
  });
  it('a family with no thought_level option has NO levels (an empty list, not a guess)', () => {
    const v = parseConfigOptions([{ ...model, currentValue: 'gemini-pro-orchestrator' }]);
    expect(v?.levels).toEqual([]);
    expect(v?.level).toBeUndefined();
  });
  it('is null for junk or when there is no model option', () => {
    expect(parseConfigOptions(undefined)).toBeNull();
    expect(parseConfigOptions([level])).toBeNull();
    expect(parseConfigOptions([null, 'x', { id: 'model' }])).toBeNull();
  });
  it('drops a current level that is not among the levels', () => {
    expect(parseConfigOptions([model, { ...level, currentValue: 'ultra' }])?.level).toBeUndefined();
  });
});

describe('levelsFromComposite', () => {
  it("reads each family's levels from its ids, in agy's own order and words; a family with no level has none", () => {
    const ids = ['gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-4-neon-xhigh', 'gemini-pro-orchestrator-neon'].map((modelId) => ({ modelId }));
    expect([...levelsFromComposite(ids)]).toEqual([
      ['gemini-4-neon', [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }]],
    ]);
  });
});
