// With no internet, account and social actions reach the screen through wrap(): what it says is what people read.
import { describe, it, expect } from 'vitest';
import { wrap } from '../src/main/handler-utils';
import { MarketplaceApiError } from '../src/renderer/state/marketplace-api-client';

const failed = async (e: unknown) => wrap(async () => { throw e; });
const OFFLINE = "Couldn't reach YouCoded's server. Check your internet connection.";

describe('wrap() on a failed call', () => {
  it('says the server could not be reached, not "fetch failed", for a network failure or timeout', async () => {
    expect(await failed(new TypeError('fetch failed'))).toEqual({ ok: false, status: 0, message: OFFLINE });
    expect(await failed(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))).toEqual({ ok: false, status: 0, message: OFFLINE });
  });

  it('keeps every other message as it is', async () => {
    expect(await failed(new Error('The account is not ready yet.'))).toMatchObject({ message: 'The account is not ready yet.' });
    expect(await failed(new MarketplaceApiError(409, 'that handle is taken'))).toEqual({ ok: false, status: 409, message: 'that handle is taken' });
  });
});
