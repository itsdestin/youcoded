// Which screen the tap or a reconnect shows: a failed question about past conversations must not read as
// "you have none". Only the decision is tested: App cannot be mounted in a unit test.
import { describe, expect, it } from 'vitest';
import { showFirstRunWelcome } from '../src/renderer/first-run-screen';

describe('who gets told "Start your first session"', () => {
  it('someone with no sessions and nothing to resume, once both are known', () => {
    expect(showFirstRunWelcome({ sessionCount: 0, hasResumable: false, sessionListLoaded: true })).toBe(true);
  });

  it('never someone whose past conversations could not be counted', () => {
    // A lost connection must not greet a user with history as new.
    expect(showFirstRunWelcome({ sessionCount: 0, hasResumable: null, sessionListLoaded: true })).toBe(false);
  });

  it('never before this computer has said which sessions are open', () => {
    expect(showFirstRunWelcome({ sessionCount: 0, hasResumable: false, sessionListLoaded: false })).toBe(false);
  });

  it('never when a conversation is already open', () => {
    expect(showFirstRunWelcome({ sessionCount: 2, hasResumable: false, sessionListLoaded: true })).toBe(false);
    expect(showFirstRunWelcome({ sessionCount: 2, hasResumable: true, sessionListLoaded: true })).toBe(false);
  });
});

import { phoneShowsNewChatScreen } from '../src/renderer/first-run-screen';
describe('a phone with no chat never shows the desktop "No active session" page', () => {
  const base = { inPhoneApp: true, sessionCount: 0, sessionListLoaded: true, pastChatOpen: false, catchingUp: false, openingLastChat: false };
  it('draws its own screen whatever the past-chats lookup said (failed, slow-and-given-up, or the closed chat itself)', () => {
    expect(phoneShowsNewChatScreen(base)).toBe(true);
  });
  it('stays out of the way while a chat is open, opening, catching up or not yet known', () => {
    expect(phoneShowsNewChatScreen({ ...base, sessionCount: 1 })).toBe(false);
    expect(phoneShowsNewChatScreen({ ...base, openingLastChat: true })).toBe(false);
    expect(phoneShowsNewChatScreen({ ...base, catchingUp: true })).toBe(false);
    expect(phoneShowsNewChatScreen({ ...base, sessionListLoaded: false })).toBe(false);
    expect(phoneShowsNewChatScreen({ ...base, pastChatOpen: true })).toBe(false);
  });
  it('never on a computer', () => {
    expect(phoneShowsNewChatScreen({ ...base, inPhoneApp: false })).toBe(false);
  });
});
