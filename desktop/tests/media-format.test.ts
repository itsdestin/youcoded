// Dollar formatting for the money card (design §3).
import { describe, it, expect } from 'vitest';
import { formatUsd } from '../src/main/media/format';

describe('formatUsd', () => {
  it('formats normal amounts to the cent', () => { expect(formatUsd(0.04)).toBe('$0.04'); expect(formatUsd(1.2)).toBe('$1.20'); expect(formatUsd(5)).toBe('$5.00'); });
  it('rounds to the nearest cent', () => expect(formatUsd(0.0349)).toBe('$0.03'));
  it('shows sub-cent amounts as under 1¢', () => { expect(formatUsd(0.004)).toBe('under 1¢'); expect(formatUsd(0.0049)).toBe('under 1¢'); });
  it('shows zero as $0.00', () => expect(formatUsd(0)).toBe('$0.00'));
  it('shows unknown as price unknown', () => { expect(formatUsd(undefined)).toBe('price unknown'); expect(formatUsd(null)).toBe('price unknown'); expect(formatUsd(NaN)).toBe('price unknown'); });
});
