// @vitest-environment jsdom
// Pins 2026-11-01 findings #10/#11: a phone can't run a model, so it is never offered "Free, on this computer"; since
// 2026-11-25 it sees a greyed "Free on this phone · Coming soon" row that cannot be opened.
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
    expect(screen.getByText('A plan you already pay for')).toBeTruthy();
  });
});

// Review fix after the merge with master (task 40): the plan row's two sentences are only ever the three pairs either
// side wrote. "No Claude" (an older iPhone) never offers Antigravity, so no "ChatGPT or Google" sentence is composed.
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
    fireEvent.click(screen.getByText('A plan you already pay for'));
    expect(screen.getByText(privacy)).toBeTruthy();
    expect(!!screen.queryByText(/Antigravity/)).toBe(agyButton);
    expect(document.body.textContent).not.toMatch(/your ChatGPT or Google|go to OpenAI or Google/);
  });
});
