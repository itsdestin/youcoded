// The assistant is offered media making exactly where the app says it is (card 267): not on the iPhone.
import { describe, it, expect } from 'vitest';
import { mediaServiceFor } from '../src/main/media/service';
import { ANDROID_LOCAL_CAPABILITIES, IOS_LOCAL_CAPABILITIES } from '../src/shared/capabilities';

describe('media making by host', () => {
  it('is handed to chats on a computer and in the Android app, never on the iPhone', () => {
    expect(mediaServiceFor(null).media).toBeDefined();
    expect(!!mediaServiceFor('android').media).toBe(ANDROID_LOCAL_CAPABILITIES.mediaOwner);
    expect(!!mediaServiceFor('ios').media).toBe(IOS_LOCAL_CAPABILITIES.mediaOwner);
    expect(mediaServiceFor('ios')).toEqual({});
  });
});
