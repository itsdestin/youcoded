import { seed, type MockState, type ScenarioId } from './scenarios';

export interface MockStore {
  getState(): MockState;
  setState(fn: (s: MockState) => MockState): void;
  subscribe(fn: () => void): () => void;
  /** When true every write resolves {ok:false} without mutating, so optimistic-revert paths run. */
  refuseWrites: boolean;
}

export function createStore(scenario: ScenarioId): MockStore {
  let state = seed(scenario);
  const subs = new Set<() => void>();
  return {
    getState: () => state,
    setState(fn) {
      state = fn(state);
      subs.forEach((f) => f());
    },
    subscribe(fn) {
      subs.add(fn);
      // Braces: `subs.delete` returns a boolean, which would not match `() => void`.
      return () => { subs.delete(fn); };
    },
    refuseWrites: scenario === 'refused',
  };
}
