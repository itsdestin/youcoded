// Workbench fake: the usage view's two reads. The "empty" scenario is a computer that has counted nothing yet.
import type { Ns } from './context';
import { getPlatform, isRemoteMode } from '../../../platform';
import { usageAccountsFixture, usageHistoryFixture } from '../fixtures/usage';

export function createUsageViewMock(empty: boolean): Ns<'usage'> {
  return {
    // As the real bridges say: only the computer's own window has it.
    supported: getPlatform() !== 'android' && !isRemoteMode(),
    history: async () => usageHistoryFixture(empty),
    accounts: async () => usageAccountsFixture(empty),
  };
}
