// @vitest-environment jsdom
// "Open settings" shows only for a provider configuration error (message contains "Settings → Providers",
// from provider-registry.ts) with a handler wired.

import { CHATGPT_MANAGE_USAGE_LINK, CHATGPT_UPGRADE_URL } from '../src/shared/chatgpt-types';
import { OPENROUTER_CREDITS_URL } from '../src/shared/provider-types';
import { beforeEach, describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, act } from '@testing-library/react';

import AttentionBanner from '../src/renderer/components/AttentionBanner';
import { CHATGPT_APP_LIMIT_MESSAGE } from '../src/shared/chatgpt-types';

// The literal message provider-registry throws when a provider has no API key.
const CONFIG_ERROR = 'OpenRouter needs an API key — add one in Settings → Providers.';
const RUNTIME_ERROR = 'upstream 502 from the provider';

function openSettingsButton(container: HTMLElement): HTMLButtonElement | null {
  return Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === 'Open settings'
  ) as HTMLButtonElement | undefined ?? null;
}

describe('AttentionBanner — provider-config Open settings jump', () => {
  afterEach(() => cleanup());

  it('shows "Open settings" and fires the handler for a provider-config error', () => {
    const onOpenProviderSettings = vi.fn();
    const { container } = render(
      <AttentionBanner state="error" errorMessage={CONFIG_ERROR} onOpenProviderSettings={onOpenProviderSettings} />
    );
    const btn = openSettingsButton(container);
    expect(btn).not.toBeNull();
    fireEvent.click(btn!);
    expect(onOpenProviderSettings).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Test Cloud is disabled in Assistant settings → Local models.', 'local'],
    ['Test Cloud is disabled in Assistant settings → Cloud providers.', undefined],
  ])('opens the settings tab the card names (%s)', (message, page) => {
    const onOpenProviderSettings = vi.fn();
    const { container } = render(
      <AttentionBanner state="error" errorMessage={message} errorCode="not-set-up" errorKind="account" providerType="openai-compatible" onOpenProviderSettings={onOpenProviderSettings} />
    );
    fireEvent.click(openSettingsButton(container)!);
    expect(onOpenProviderSettings.mock.calls[0]?.[0]).toBe(page);
  });

  // A phone has no Local models page, so the card names the computer and offers no button to it.
  it.each([
    ['not-set-up', 'account', 'Test is disabled in Assistant settings → Local models.', 'Test is disabled in Local models on your computer.'],
    ['engine-outdated', 'model-load', 'x', 'The local engine is out of date. Update it in Local models on your computer.'],
    ['out-of-memory', 'model-load', 'x', "There isn't enough memory to load this model. A shorter context length in its settings (Local models on your computer) often helps."],
  ])('on a phone, sends %s to the computer', (errorCode, errorKind, message, line) => {
    (window as any).__PLATFORM__ = 'android';
    try {
      const { container } = render(
        <AttentionBanner state="error" errorMessage={message} errorCode={errorCode} errorKind={errorKind} onOpenProviderSettings={vi.fn()} />
      );
      expect(container.textContent).toContain(line);
      expect(container.textContent).not.toContain('Assistant settings');
      expect(openSettingsButton(container)).toBeNull();
    } finally {
      delete (window as any).__PLATFORM__;
    }
  });

  it('does NOT show the button for a generic runtime error', () => {
    const { container } = render(
      <AttentionBanner state="error" errorMessage={RUNTIME_ERROR} onOpenProviderSettings={vi.fn()} />
    );
    expect(openSettingsButton(container)).toBeNull();
  });

  it('does NOT show the button when account links are off (the buddy)', () => {
    const { container } = render(
      <AttentionBanner state="error" errorMessage={CONFIG_ERROR} />
    );
    expect(openSettingsButton(container)).toBeNull();
  });
});

describe('AttentionBanner — the plan-limit card', () => {
  // The exact sentence chatGptLimitMessage() emits (shared/chatgpt-types.ts);
  // the card keys on it via isChatGptLimitMessage().
  const LIMIT_MSG = "You have reached ChatGPT's 5-hour session limit (Resets @ 6:43pm).";
  const openExternal = vi.fn();
  beforeEach(() => { openExternal.mockClear(); (window as any).claude = { shell: { openExternal } }; });
  afterEach(() => { cleanup(); delete (window as any).claude; });

  function planButtons(container: HTMLElement): { switchBtn: HTMLButtonElement | null; upgradeBtn: HTMLButtonElement | null } {
    return {
      switchBtn: buttonByText(container, 'Switch providers'),
      upgradeBtn: buttonByText(container, 'Upgrade plan'),
    };
  }

  it('shows Upgrade plan only for a plan-limit error where account links are on', () => {
    const { container } = render(<AttentionBanner state="error" errorMessage={LIMIT_MSG} accountLinks />);
    const { switchBtn, upgradeBtn } = planButtons(container);
    expect(upgradeBtn).not.toBeNull();
    expect(switchBtn).toBeNull(); // no onSwitchProviders wired
    fireEvent.click(upgradeBtn!);
    expect(openExternal).toHaveBeenCalledWith(CHATGPT_UPGRADE_URL);
  });

  it('offers BOTH Switch providers and Upgrade plan side by side', () => {
    const onSwitch = vi.fn();
    const { container } = render(
      <AttentionBanner state="error" errorMessage={LIMIT_MSG} onSwitchProviders={onSwitch} accountLinks />
    );
    const { switchBtn, upgradeBtn } = planButtons(container);
    expect(switchBtn).not.toBeNull();
    expect(upgradeBtn).not.toBeNull();
    fireEvent.click(switchBtn!);
    fireEvent.click(upgradeBtn!);
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith(CHATGPT_UPGRADE_URL);
  });

  it('does NOT show Upgrade plan for a generic runtime error', () => {
    const { container } = render(
      <AttentionBanner state="error" errorMessage={RUNTIME_ERROR} accountLinks />
    );
    expect(planButtons(container).upgradeBtn).toBeNull();
  });

  it('does NOT show Upgrade plan when account links are off (the buddy)', () => {
    const { container } = render(<AttentionBanner state="error" errorMessage={LIMIT_MSG} />);
    expect(planButtons(container).upgradeBtn).toBeNull();
  });

  it('the official route\'s limit offers Manage usage and Switch Providers — no Upgrade plan, no Try again', () => {
    const { container } = render(
      <AttentionBanner state="error" errorMessage={CHATGPT_APP_LIMIT_MESSAGE} onRetry={vi.fn()}
        onSwitchProviders={vi.fn()} accountLinks />
    );
    const { switchBtn, upgradeBtn } = planButtons(container);
    expect(switchBtn).not.toBeNull();
    expect(upgradeBtn).toBeNull();
    expect(buttonByText(container, 'Try again')).toBeNull();
    fireEvent.click(buttonByText(container, 'Manage usage')!);
    expect(openExternal).toHaveBeenCalledWith(CHATGPT_MANAGE_USAGE_LINK);
  });

  it('the Codex route\'s limit never offers Manage usage', () => {
    const { container } = render(<AttentionBanner state="error" errorMessage={LIMIT_MSG} accountLinks />);
    expect(buttonByText(container, 'Manage usage')).toBeNull();
  });
});

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | null {
  return Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === text,
  ) as HTMLButtonElement | undefined ?? null;
}

describe('AttentionBanner — the stuck line', () => {
  afterEach(() => cleanup());

  // Claude Code sessions HAVE a Terminal view, so the pointer is the right
  // resolution path there — and the default when no provider is passed.
  it('points a Claude Code session at Terminal view', () => {
    for (const provider of ['claude', undefined] as const) {
      const { container } = render(<AttentionBanner state="stuck" provider={provider} />);
      expect(container.textContent).toMatch(/check Terminal view/);
      cleanup();
    }
  });

  // A native session has no Terminal view; the pointer would be a dead end.
  it('does NOT point a native session at Terminal view', () => {
    const { container } = render(<AttentionBanner state="stuck" provider="native" />);
    expect(container.textContent).toMatch(/Still waiting on your assistant\.$/);
    expect(container.textContent).not.toMatch(/Terminal/);
    expect(container.querySelector('button')).toBeNull();
  });

  // ChatView passing the provider to the banner is pinned by ast-grep chatview-passes-provider-to-attentionbanner.
});

describe('AttentionBanner — the stalled card', () => {
  afterEach(() => cleanup());

  it('says the provider MAY have stalled and never names a cause', () => {
    const { container } = render(<AttentionBanner state="stalled" stalledSince={Date.now() - 134_000} />);
    expect(container.textContent).toMatch(/may have stopped responding/i);
    expect(container.textContent).not.toMatch(/openrouter/i);
    expect(container.textContent).not.toMatch(/network|internet|connection/i);
  });

  it('counts UP from stalledSince', () => {
    const { container } = render(<AttentionBanner state="stalled" stalledSince={Date.now() - 134_000} />);
    expect(container.textContent).toMatch(/2m 14s/);
  });

  it('offers BOTH Retry and Stop, and fires each handler', () => {
    const onRetry = vi.fn();
    const onStop = vi.fn();
    const { container } = render(
      <AttentionBanner state="stalled" stalledSince={Date.now()} onRetry={onRetry} onStop={onStop} />,
    );
    const retry = buttonByText(container, 'Try again');
    const stop = buttonByText(container, 'Stop');
    expect(retry).not.toBeNull();
    expect(stop).not.toBeNull();
    fireEvent.click(retry!);
    fireEvent.click(stop!);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('renders as a destructive (red) card', () => {
    const { container } = render(<AttentionBanner state="stalled" stalledSince={Date.now()} />);
    expect(container.querySelector('.ring-\\[var\\(--destructive\\)\\]')).not.toBeNull();
  });
});

// A session-error's errorCode, not its sentence, picks the card's button.
describe('AttentionBanner — errorCode picks the action', () => {
  afterEach(() => cleanup());
  const button = (c: HTMLElement, label: string) =>
    Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.trim() === label) ?? null;

  // The sign-in fix is on the card itself. A computer can open the browser; a phone visiting is told to sign
  // in there.
  beforeEach(() => { (window as any).claude = { ...(window as any).claude, capabilities: { openExternal: true } }; });
  afterEach(() => { if ((window as any).claude) delete (window as any).claude.capabilities; });
  it.each(['chatgpt-signin-expired', 'chatgpt-signin-required'])(
    '%s offers Sign in, not Open settings', (code) => {
      const { container } = render(
        <AttentionBanner state="error" errorMessage="x" errorCode={code} onOpenProviderSettings={vi.fn()} />,
      );
      expect(button(container, 'Sign in')).not.toBeNull();
      expect(openSettingsButton(container)).toBeNull();
    });

  it.each(['openrouter-key-rejected', 'openrouter-key-expired'])(
    '%s offers both ways back: Paste a new key (the key window) and Sign in with OpenRouter', (code) => {
      const onOpen = vi.fn();
      const { container } = render(
        <AttentionBanner state="error" errorMessage="x" errorCode={code} onOpenProviderSettings={onOpen} />,
      );
      expect(button(container, 'Sign in with OpenRouter')).not.toBeNull();
      fireEvent.click(button(container, 'Paste a new key')!);
      expect(onOpen).toHaveBeenCalledOnce();
    });

  it('a ChatGPT that was never connected says to sign in, not that a sign-in expired', () => {
    const { container } = render(<AttentionBanner state="error" errorMessage="x" errorCode="chatgpt-signin-required" onOpenProviderSettings={vi.fn()} />);
    expect(container.textContent).toContain('Sign in to ChatGPT to use this model.');
    expect(button(container, 'Sign in')).not.toBeNull();
  });

  it.each([['key', 'Paste a new key', 'Sign in with OpenRouter'], ['browser', 'Sign in with OpenRouter', 'Paste a new key']])(
    'an OpenRouter connection made by %s offers only that way back', async (via, shown, hidden) => {
      (window as any).claude.providers = { list: async () => [{ id: 'openrouter', type: 'openrouter', connectedVia: via }] };
      const { container } = render(
        <AttentionBanner state="error" errorMessage="x" errorCode="openrouter-key-rejected" onOpenProviderSettings={vi.fn()} />,
      );
      await vi.waitFor(() => expect(button(container, hidden)).toBeNull());
      expect(button(container, shown)).not.toBeNull();
      delete (window as any).claude.providers;
    });

  it('not enough credit offers Add credit, and not Settings', () => {
    const openExternal = vi.fn();
    (window as any).claude = { shell: { openExternal } };
    const { container } = render(
      <AttentionBanner state="error" errorMessage="x" errorCode="openrouter-credit-short"
        onOpenProviderSettings={vi.fn()} accountLinks />,
    );
    expect(openSettingsButton(container)).toBeNull();
    fireEvent.click(button(container, 'Add credit')!);
    expect(openExternal).toHaveBeenCalledWith(OPENROUTER_CREDITS_URL);
    delete (window as any).claude;
  });

  it('a refused request never offers Settings, even if its text names the screen', () => {
    const { container } = render(
      <AttentionBanner state="error" errorMessage="flagged — see Assistant settings → Cloud providers"
        errorCode="openrouter-request-refused" onOpenProviderSettings={vi.fn()} accountLinks />,
    );
    expect(openSettingsButton(container)).toBeNull();
    expect(button(container, 'Add credit')).toBeNull();
  });

  it.each([
    'OpenRouter needs an API key — add one in Assistant settings → Cloud providers.',
    'Sign in with ChatGPT in Settings → Model Providers to use this model.',
  ])('with no code, the screen name still earns the button: %s', (msg) => {
    const { container } = render(
      <AttentionBanner state="error" errorMessage={msg} onOpenProviderSettings={vi.fn()} />,
    );
    expect(openSettingsButton(container)).not.toBeNull();
  });
});

describe('AttentionBanner — the sorted error card (error-card.questions)', () => {
  afterEach(() => cleanup());
  const buttons = (c: HTMLElement) => Array.from(c.querySelectorAll('button')).map((b) => b.textContent?.trim());

  it('a temporary failure: plain sentence, the provider\'s words under Details, Switch model + Try again (filled, last)', () => {
    const onRetry = vi.fn(); const onSwitchProviders = vi.fn();
    const { container, getByText } = render(
      <AttentionBanner state="error" errorKind="temporary" errorCode="overloaded" providerType="anthropic"
        errorMessage="Overloaded (provider error 529)" onRetry={onRetry} onSwitchProviders={onSwitchProviders} />);
    expect(getByText('Anthropic is overloaded right now. The app tried again for about a minute.')).toBeTruthy();
    expect(buttons(container)).toEqual(expect.arrayContaining(['Details', 'Switch model', 'Try again']));
    fireEvent.click(Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Try again')!);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  // While a summary runs the computer refuses these, and Try again is fire-and-forget: it looked broken.
  // The engine takes up to half a minute to boot, and presses meanwhile are ignored: the card has to show it.
  it('"Restart engine" says it is restarting, and is held until it is done', async () => {
    let ready!: () => void;
    const onRestartEngine = vi.fn(() => new Promise<void>((res) => { ready = res; }));
    const { getByRole } = render(
      <AttentionBanner state="error" errorCode="engine-stopped" errorKind="unknown" errorMessage="it stopped" onRestartEngine={onRestartEngine} />);
    fireEvent.click(getByRole('button', { name: 'Restart engine' }));
    expect((getByRole('button', { name: 'Restarting…' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { ready(); });
    expect((getByRole('button', { name: 'Restart engine' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('while a summary runs, the card drops the buttons that would do nothing', () => {
    const all = { onRetry: vi.fn(), onSummarise: vi.fn(), onRestartEngine: vi.fn(), onSwitchProviders: vi.fn() };
    const { container } = render(<AttentionBanner state="error" errorKind="temporary" errorCode="overloaded" errorMessage="x" {...all} summarising />);
    expect(buttons(container)).toContain('Switch model');
    expect(buttons(container)).not.toContain('Try again');
    cleanup();
    const tooLong = render(<AttentionBanner state="error" errorKind="too-long" errorCode="context-too-long" errorMessage="x" {...all} summarising />);
    expect(buttons(tooLong.container)).not.toContain('Summarise and continue');
  });

  it('an account failure offers no Try again', () => {
    const { container } = render(
      <AttentionBanner state="error" errorKind="account" errorCode="key-rejected" providerType="anthropic"
        errorMessage="invalid x-api-key" onRetry={vi.fn()} onOpenProviderSettings={vi.fn()} />);
    expect(buttons(container)).toContain('Open settings');
    expect(buttons(container)).not.toContain('Try again');
  });

  it('a button whose handler this screen lacks is left out, never drawn dead', () => {
    const { container } = render(
      <AttentionBanner state="error" errorKind="too-long" errorCode="context-too-long" providerType="anthropic" errorMessage="prompt is too long: 2 tokens > 1 maximum" />);
    expect(buttons(container)).not.toContain('Summarise and continue');
  });

  it('an error from an older host (no kind) renders exactly as before', () => {
    const { getByText } = render(<AttentionBanner state="error" errorMessage="upstream 502 from the provider" />);
    expect(getByText('upstream 502 from the provider')).toBeTruthy();
  });
});
