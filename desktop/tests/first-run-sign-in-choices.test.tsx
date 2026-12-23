// @vitest-environment jsdom
// First run's sign-in choices are unmounted while the browser opens; they come back where the person was.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { SignInChoices } from '../src/renderer/components/first-run/SignInChoices';

beforeEach(() => { (window as any).claude = { capabilities: { claudeCode: true, openExternal: true } }; });
afterEach(() => { cleanup(); delete (window as any).claude; });

describe('coming back from a sign-in button', () => {
  it('an offline press reopens its page with the notice', () => {
    render(<SignInChoices chatGpt antigravity={null} onPick={vi.fn()} offline lastWay="openrouter" />);
    expect(screen.getByText('No internet connection. Connect, then try again.')).toBeInTheDocument();
    expect(screen.getByText('Pay as you go')).toBeInTheDocument();
  });

  it('a cancelled or failed sign-in reopens its page', () => {
    render(<SignInChoices chatGpt antigravity={null} onPick={vi.fn()} lastWay="chatgpt" />);
    expect(screen.getByRole('button', { name: 'Log in with ChatGPT' })).toBeInTheDocument();
  });

  it('the first visit shows the three choices', () => {
    render(<SignInChoices chatGpt antigravity={null} onPick={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /All options/ })).not.toBeInTheDocument();
  });
});
