import { describe, it, expect } from 'vitest';
import { errorCardCopy, retryWaitLine, providerName, billingUrl } from '../src/renderer/components/error-card-copy';

// The decisions this pins: docs/active/design/2026-10-21-error-card/
// error-card.questions.answers.json (Q-1 … Q-5).
describe('errorCardCopy — one plain sentence and the right way forward per kind', () => {
  it('temporary: names the provider, says the app already tried, offers Switch model + Try again (Q-1)', () => {
    const c = errorCardCopy('temporary', 'overloaded', 'Overloaded (provider error 529)', 'anthropic')!;
    // WHY: assert the facts the code computes (provider name, the cause), not the exact sentence.
    expect(c.line).toMatch(/Anthropic/);
    expect(c.line).toMatch(/overloaded/i);
    expect(c.details).toBe('Overloaded (provider error 529)');
    expect(c.actions).toEqual(['switch-model', 'try-again']);
    expect(errorCardCopy('temporary', 'network', 'Cannot connect to API: getaddrinfo EAI_AGAIN', 'openai')!.line).toMatch(/OpenAI/);
  });

  it('account: never Try again; the button that fixes it plus Switch model (Q-2)', () => {
    expect(errorCardCopy('account', 'key-rejected', 'invalid x-api-key', 'anthropic')).toMatchObject({ line: expect.stringMatching(/Anthropic/), actions: ['open-settings'] });
    expect(errorCardCopy('account', 'spend-limit', 'cap reached', 'anthropic')).toMatchObject({ actions: ['switch-model', 'billing'] });
    expect(errorCardCopy('account', 'quota-exhausted', 'You exceeded your current quota', 'openai')).toMatchObject({ actions: ['switch-model', 'billing'] });
    // No billing page known for this provider → Settings instead, never a dead link.
    expect(errorCardCopy('account', 'out-of-credits', 'no credit', 'openai-compatible')).toMatchObject({ actions: ['switch-model', 'open-settings'] });
    for (const code of ['key-rejected', 'spend-limit', 'quota-exhausted', 'out-of-credits', 'no-access', 'model-unavailable']) {
      expect(errorCardCopy('account', code, 'x', 'anthropic')!.actions).not.toContain('try-again');
    }
  });

  it('too-long: Summarise and continue only (Q-3)', () => {
    const c = errorCardCopy('too-long', 'context-too-long', 'x', 'anthropic');
    expect(c!.line).toBeTruthy();
    expect(errorCardCopy('too-long', 'context-too-long', 'prompt is too long: 210000 tokens > 200000 maximum', 'anthropic'))
      .toEqual({ line: expect.any(String), details: 'prompt is too long: 210000 tokens > 200000 maximum', actions: ['summarise'] });
  });

  it('blocked: no Try again — the same request is refused again', () => {
    expect(errorCardCopy('blocked', 'moderation', 'flagged', 'openrouter')!.actions).toEqual(['switch-model']);
  });

  it('unknown: the provider\'s own words ARE the line — never a guessed cause — with Report bug and Try again', () => {
    expect(errorCardCopy('unknown', null, 'messages: text content blocks must be non-empty', 'anthropic'))
      .toEqual({ line: 'messages: text content blocks must be non-empty', details: null, actions: ['report-bug', 'try-again'] });
  });

  it('leaves cards that already have their own wording and buttons alone, and an older host\'s error (no kind)', () => {
    expect(errorCardCopy('account', 'openrouter-credit-short', 'x', 'openrouter')).toBeNull();
    expect(errorCardCopy('account', 'chatgpt-signin-expired', 'x', 'chatgpt')).toBeNull();
    expect(errorCardCopy(null, null, 'x', 'anthropic')).toBeNull();
  });

  it('a provider it cannot name gets a generic name, never "undefined"; billing pages exist only where known', () => {
    expect(providerName(undefined)).toBeTruthy();
    expect(providerName(undefined)).not.toMatch(/undefined/i);
    expect(providerName('openai-compatible')).toBeTruthy();
    expect(providerName('openai-compatible')).not.toBe(providerName('anthropic'));
    expect(billingUrl('anthropic')).toMatch(/^https:\/\/platform\.claude\.com\//);
    expect(billingUrl('openrouter')).toBeNull();
  });
});

describe('retryWaitLine — the thinking line names why it is waiting (Q-5)', () => {
  it('names the reason and counts down', () => {
    expect(retryWaitLine('overloaded', 'anthropic', 8)).toMatch(/anthropic/i);
    expect(retryWaitLine('overloaded', 'anthropic', 8)).toMatch(/\b8s?\b/);
    expect(retryWaitLine('network', 'anthropic', 0)).toMatch(/anthropic/i);
    // WHY: the line names WHY it is waiting, so two reasons must read differently.
    expect(retryWaitLine('overloaded', 'anthropic', 8)).not.toBe(retryWaitLine('network', 'anthropic', 8));
  });
  it('has nothing to say without a reason (the stream watchdog keeps its own line)', () => {
    expect(retryWaitLine(undefined, 'anthropic', 5)).toBeNull();
  });
});

describe('a custom provider reads naturally mid-sentence', () => {
  it('never says "Your The provider" or "reach The provider"', () => {
    // WHY: the bug is the capitalised fallback name leaking mid-sentence; check that, not the sentences.
    const lines = [
      errorCardCopy('account', 'no-access', '', 'openai-compatible')?.line,
      errorCardCopy('account', 'out-of-credits', '', 'openai-compatible')?.line,
      errorCardCopy('temporary', 'network', '', 'openai-compatible')?.line,
      retryWaitLine('network', 'openai-compatible', 0),
    ];
    for (const l of lines) {
      expect(l).toMatch(/provider/i);
      expect(l).not.toMatch(/\b(your|reach) The provider/);
    }
  });
});


describe('the card for a local model that could not load (card #333 round 3)', () => {
  it.each([
    ['newer-engine', ['switch-model']],
    ['file-missing', ['switch-model']],
    ['drive-away', ['switch-model', 'try-again']],
    ['damaged', ['switch-model']],
    ['out-of-memory', ['switch-model', 'try-again']],
  ])('%s keeps the engine words under Details and offers no pointless retry', (code, actions) => {
    const c = errorCardCopy('model-load', code, "engine's own words", 'local-engine')!;
    expect(c.line).toBeTruthy();
    expect(c.details).toBe("engine's own words");
    expect(c.actions).toEqual(actions);
  });
  it('an unrecognised load failure shows the engine\'s words as the line, never a guessed cause', () => {
    const c = errorCardCopy('model-load', 'unknown-load-failure', 'something odd', 'local-engine')!;
    expect(c.line).toBe('something odd');
    expect(c.actions).toEqual(['switch-model', 'report-bug', 'try-again']);
  });
  it('the five causes each give a different line', () => {
    const lines = ['newer-engine', 'file-missing', 'drive-away', 'damaged', 'out-of-memory']
      .map((code) => errorCardCopy('model-load', code, 'x', 'local-engine')!.line);
    expect(new Set(lines).size).toBe(5);
  });
  it('a passing engine condition keeps Try again', () => {
    const c = errorCardCopy('temporary', 'load-busy', 'x', 'local-engine')!;
    expect(c.line).toBeTruthy();
    expect(c.actions).toContain('try-again');
  });
});
