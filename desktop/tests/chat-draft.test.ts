// @vitest-environment jsdom
// One draft per chat on this device (state/chat-draft.ts): how refused words are added, and how two tabs of one chat come to share a draft.
import { afterEach, describe, expect, it } from 'vitest';
import { appendDraft, draftKeyOf, mergeWords, resetChatDraftForTests, shareDraft, tabShowing } from '../src/renderer/state/chat-draft';
import { readComposerDraft, writeComposerDraft } from '../src/renderer/components/composer-draft-recovery';
import { getChatNotice, showChatNotice } from '../src/renderer/state/chat-notice-store';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

afterEach(() => { resetChatDraftForTests(); });

describe('mergeWords: refused words are added once, never over what is there (review 7)', () => {
  it('an empty box takes them', () => { expect(mergeWords('', 'hello')).toBe('hello'); expect(mergeWords('  \n', 'hello')).toBe('hello'); });
  it('otherwise they go on a new line', () => { expect(mergeWords('typed', 'refused')).toBe('typed\nrefused'); });
  it('nothing to add changes nothing', () => { expect(mergeWords('typed', '')).toBe('typed'); expect(mergeWords('typed', '   ')).toBe('typed'); });
  it('a box that already ENDS with exactly those words is left alone (the same refusal twice)', () => { expect(mergeWords('a\nrefused', 'refused')).toBe('a\nrefused'); });
  it('a short refused word that merely sits inside a longer draft is NOT swallowed', () => {
    expect(mergeWords('please send the report', 'send')).toBe('please send the report\nsend');
    expect(mergeWords('ok', 'ok then')).toBe('ok\nok then');
  });
});

describe('two tabs of one chat share one draft key, named only through shareDraft', () => {
  const live = () => { Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true }); };
  it('every tab is its own key until the main process names a replacement', () => {
    expect(draftKeyOf('old')).toBe('old'); expect(draftKeyOf('new')).toBe('new');
    shareDraft('old', 'new');
    expect(draftKeyOf('new')).toBe('old'); expect(draftKeyOf('old')).toBe('old');
    expect(tabShowing('old')).toBe('new');                       // the sentence belongs to the replacement from now on
  });
  it('an unrelated tab never joins', () => { shareDraft('old', 'new'); expect(draftKeyOf('other')).toBe('other'); });
  it('words already in the replacement are folded into the shared draft, once, never lost', () => {
    live();
    writeComposerDraft('composer:old', { text: 'old words', attachments: [] });
    writeComposerDraft('composer:new', { text: 'its own words', attachments: [] });
    shareDraft('old', 'new'); shareDraft('old', 'new');           // safe to say twice
    expect(readComposerDraft('composer:old')?.text).toBe('old words\nits own words');
    expect(readComposerDraft('composer:new')).toBeFalsy();
  });
  it('words added for the old tab after the swap go to the one draft', () => {
    live();
    shareDraft('old', 'new');
    appendDraft('old', 'refused', []);
    appendDraft('new', 'refused', []);                           // the same refusal seen from the other tab: not doubled
    expect(readComposerDraft('composer:old')?.text).toBe('refused');
  });
  it('the "back in the box" sentence moves with the draft', () => {
    showChatNotice('old', { key: 'send-restored', text: "Your message wasn't sent. It's back in the box.", tone: 'warn', leave: 'resolved' });
    shareDraft('old', 'new');
    expect(getChatNotice('new')?.key).toBe('send-restored'); expect(getChatNotice('old')).toBeUndefined();
  });
});
