// @vitest-environment jsdom
// A phone can't run a model, so it is never offered "Free, on this computer": it sees a greyed "Free
// on this phone · Coming soon" row that cannot be opened.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { SignInChoices } from '../src/renderer/components/first-run/SignInChoices';

afterEach(() => { delete (window as any).__PLATFORM__; delete (window as any).claude; cleanup(); });

describe('first-run provider choice on a phone', () => {
  it('offers the free local-model row on a computer', () => {
    (window as any).__PLATFORM__ = 'electron';
    render(<SignInChoices antigravity={null} chatGpt onPick={() => {}} />);
    expect(screen.getByText('Free, on this computer')).toBeTruthy();
  });
  it('in the Android app shows it as "Coming soon", and pressing it opens nothing', () => {
    (window as any).__PLATFORM__ = 'android';
    const onPick = vi.fn();
    render(<SignInChoices antigravity={null} chatGpt onPick={onPick} />);
    expect(screen.queryByText('Free, on this computer')).toBeNull();
    const row = screen.getByText('Free on this phone').closest('[aria-disabled="true"]')!;
    expect(row).toBeTruthy();
    expect(screen.getByText('Coming soon')).toBeTruthy();
    fireEvent.click(row);
    expect(screen.queryByText('Use a local model')).toBeNull(); // no second page
    expect(onPick).not.toHaveBeenCalled();
    // WHY a key phrase, not the sentence: wording is free to change (no-sentence-pins guard).
    expect(screen.getByText(/already pay/)).toBeTruthy();
  });
});

// The plan row has only three wording pairs: with no Claude, Antigravity is never offered either.
describe('the plan row wording, by what this screen offers', () => {
  const cases = [
    { claude: true, agy: 'signed-in' as const, summary: 'Use your Claude, ChatGPT or Google subscription.', privacy: 'Messages go to Anthropic, OpenAI or Google, as in their own apps.', agyButton: true },
    { claude: true, agy: null, summary: 'Use your Claude or ChatGPT subscription.', privacy: 'Messages go to Anthropic or OpenAI, as in their own apps.', agyButton: false },
    { claude: false, agy: null, summary: 'Use your ChatGPT subscription.', privacy: 'Messages go to OpenAI, as in its own app.', agyButton: false },
    { claude: false, agy: 'signed-in' as const, summary: 'Use your ChatGPT subscription.', privacy: 'Messages go to OpenAI, as in its own app.', agyButton: false },
  ];
  it.each(cases)('claude $claude, antigravity $agy', ({ claude, agy, summary, privacy, agyButton }) => {
    (window as any).__PLATFORM__ = 'electron';
    (window as any).claude = { capabilities: { claudeCode: claude } };
    render(<SignInChoices antigravity={agy} chatGpt onPick={() => {}} />);
    expect(screen.getByText(summary)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /already pay/i }));
    expect(screen.getByText(privacy)).toBeTruthy();
    expect(!!screen.queryByText(/Antigravity/)).toBe(agyButton);
    // Without the Antigravity button, Google is never named.
    if (!agyButton) expect(document.body.textContent).not.toContain('Google');
  });
});
