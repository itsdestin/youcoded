import { describe, expect, it } from 'vitest';
import { familiesFromLegacy, legacyLevelName, parseConfigOptions, splitLegacyId } from '../src/main/agy/config-options';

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

describe('legacy composite ids', () => {
  it('splits a trailing level; an id without one is a bare family', () => {
    expect(splitLegacyId('gemini-4-neon-xhigh')).toEqual({ family: 'gemini-4-neon', level: 'xhigh' });
    expect(splitLegacyId('gemini-pro-orchestrator-neon')).toEqual({ family: 'gemini-pro-orchestrator-neon' });
  });
  it('names the levels the way agy does', () => {
    expect(legacyLevelName('xhigh')).toBe('Extra');
    expect(legacyLevelName('low')).toBe('Low');
  });
  it('groups into families in first-seen order with levels in canonical order', () => {
    const families = familiesFromLegacy([
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }, { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' }, { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
    ]);
    expect(families).toEqual([
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', levels: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] },
      { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', levels: [] },
    ]);
  });
});
