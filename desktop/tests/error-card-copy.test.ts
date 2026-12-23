import { describe, it, expect } from 'vitest';
import { errorCardCopy, retryWaitLine, providerName, billingUrl } from '../src/renderer/components/error-card-copy';

// Decisions: docs/active/design/2026-10-21-error-card/error-card.questions.answers.json.
describe('errorCardCopy — one plain sentence and the right way forward per kind', () => {
  it('temporary: names the provider, says the app already tried, offers Switch model + Try again (Q-1)', () => {
    const c = errorCardCopy('temporary', 'overloaded', 'Overloaded (provider error 529)', 'anthropic')!;
    expect(c.line).toBe('Anthropic is overloaded right now. The app tried again for about a minute.');
    expect(c.details).toBe('Overloaded (provider error 529)');
    expect(c.actions).toEqual(['switch-model', 'try-again']);
    expect(errorCardCopy('temporary', 'network', 'Cannot connect to API: getaddrinfo EAI_AGAIN', 'openai')!.line).toContain("Couldn't reach OpenAI");
    // The app has just checked the connection: the card may not send the person to check it.
    expect(errorCardCopy('temporary', 'network', '', 'openai')!.line).not.toMatch(/internet/i);
  });

  it('a reply cut off before it finished says so, without claiming a minute of retries', () => {
    expect(errorCardCopy('temporary', 'unfinished', 'Response stream ended without a finish reason.', 'openai-compatible')!.line)
      .toBe("The provider didn't finish answering. The app tried again.");
  });

  it('a local model or server that is down is not blamed on the internet', () => {
    expect(errorCardCopy('temporary', 'local-unreachable', 'x', 'local-engine')!.line).toBe("The local model isn't answering. The app tried again for about a minute.");
    expect(errorCardCopy('temporary', 'local-unreachable', 'x', 'openai-compatible')!.line).toBe("The local model server isn't answering. The app tried again for about a minute.");
    expect(retryWaitLine('local-unreachable', 'openai-compatible', 8)).toBe("The local model server isn't answering — trying again in 8s…");
  });

  it('a closed local model app is named in one line, with no empty Details and no claimed minute', () => {
    const line = "Ollama isn't running. Open it, then Try again.";
    expect(errorCardCopy('temporary', 'local-app-closed', line, 'openai-compatible'))
      .toEqual({ line, details: null, actions: ['switch-model', 'try-again'] });
  });

  it('a silent provider gets one plain line, Switch model and Try again, no bug report', () => {
    const c = errorCardCopy('unknown', 'no-answer', "The model didn't begin responding within 255 seconds.", 'openrouter')!;
    expect(c.line).toBe("OpenRouter didn't answer. The app tried twice.");
    expect(c.details).toContain('255 seconds');
    expect(c.actions).toEqual(['switch-model', 'try-again']);
  });

  it('a long rate limit says when to try again, with the provider\'s words under Details', () => {
    expect(errorCardCopy('temporary', 'long-wait', 'The provider asked to wait. Try again after 1:00 PM.\nRate limit exceeded (provider error 429)', 'openrouter'))
      .toEqual({ line: 'The provider asked to wait. Try again after 1:00 PM.', details: 'Rate limit exceeded (provider error 429)', actions: ['switch-model', 'try-again'] });
  });

  it('a local engine that crashed or cannot start offers Restart engine, its output under Details', () => {
    expect(errorCardCopy('unknown', 'engine-start', 'The local engine exited during startup. Engine output:\nboom', 'local-engine'))
      .toEqual({ line: "The local engine couldn't start.", details: 'The local engine exited during startup. Engine output:\nboom', actions: ['switch-model', 'report-bug', 'restart-engine'] });
    expect(errorCardCopy('unknown', 'engine-stopped', 'x', 'local-engine')!.line).toBe('The local engine keeps crashing.');
  });

  it('account: never Try again; the button that fixes it plus Switch model (Q-2)', () => {
    expect(errorCardCopy('account', 'key-rejected', 'invalid x-api-key', 'anthropic')).toMatchObject({ line: "Anthropic didn't accept your API key.", actions: ['open-settings'] });
    expect(errorCardCopy('account', 'spend-limit', 'cap reached', 'anthropic')).toMatchObject({ actions: ['switch-model', 'billing'] });
    expect(errorCardCopy('account', 'quota-exhausted', 'You exceeded your current quota', 'openai')).toMatchObject({ actions: ['switch-model', 'billing'] });
    // No billing page known for this provider → Settings instead, never a dead link.
    expect(errorCardCopy('account', 'out-of-credits', 'no credit', 'openai-compatible')).toMatchObject({ actions: ['switch-model', 'open-settings'] });
    for (const code of ['key-rejected', 'spend-limit', 'quota-exhausted', 'out-of-credits', 'no-access', 'model-unavailable']) {
      expect(errorCardCopy('account', code, 'x', 'anthropic')!.actions).not.toContain('try-again');
    }
  });

  it('a provider that is not set up: the app\'s own sentence, the way to settings, no Try again (Q-1, Q-2)', () => {
    const words = 'OpenRouter needs an API key — add one in Assistant settings → Cloud providers.';
    expect(errorCardCopy('account', 'not-set-up', words, 'openrouter'))
      .toEqual({ line: words, details: null, actions: ['switch-model', 'open-settings'] });
  });

  it('too-long: Summarise and continue only (Q-3)', () => {
    expect(errorCardCopy('too-long', 'context-too-long', 'prompt is too long: 210000 tokens > 200000 maximum', 'anthropic'))
      .toEqual({ line: 'This conversation is too long for this model.', details: 'prompt is too long: 210000 tokens > 200000 maximum', actions: ['summarise'] });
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

  it('a provider it cannot name says "The provider", and billing pages exist only where known', () => {
    expect(providerName(undefined)).toBe('The provider');
    expect(providerName('openai-compatible')).toBe('The provider');
    expect(billingUrl('anthropic')).toMatch(/^https:\/\/platform\.claude\.com\//);
    expect(billingUrl('openrouter')).toBeNull();
  });
});

describe('retryWaitLine — the thinking line names why it is waiting (Q-5)', () => {
  it('names the reason and counts down', () => {
    expect(retryWaitLine('overloaded', 'anthropic', 8)).toBe('Anthropic is overloaded — trying again in 8s…');
    expect(retryWaitLine('network', 'anthropic', 0)).toBe("Can't reach Anthropic — trying again…");
  });
  it('has nothing to say without a reason (the stream watchdog keeps its own line)', () => {
    expect(retryWaitLine(undefined, 'anthropic', 5)).toBeNull();
  });
});

describe('the keychain', () => {
  it('shows its own sentence with a way to Settings, never Report bug', () => {
    const line = 'Secure key storage is currently unavailable. Unlock your system keychain if it is locked, then try again.';
    expect(errorCardCopy('account', 'keychain', line, 'anthropic')).toEqual({ line, details: null, actions: ['open-settings', 'try-again'] });
  });
});

describe('a custom provider reads naturally mid-sentence', () => {
  it('never says "Your The provider" or "reach The provider"', () => {
    expect(errorCardCopy('account', 'no-access', '', 'openai-compatible')?.line).toBe("Your provider key doesn't have access to this model.");
    expect(errorCardCopy('account', 'out-of-credits', '', 'openai-compatible')?.line).toBe('Your provider account is out of credit.');
    expect(errorCardCopy('temporary', 'network', '', 'openai-compatible')?.line).toMatch(/^Couldn't reach the provider\./);
    expect(retryWaitLine('network', 'openai-compatible', 0)).toBe("Can't reach the provider — trying again…");
  });
});


describe('the card for a local model that could not load (card #333 round 3)', () => {
  it.each([
    ['newer-engine', 'This model needs a newer version of the local engine than YouCoded has.', ['switch-model']],
    ['engine-outdated', 'The local engine is out of date. Update it in Assistant settings → Local models.', ['switch-model', 'open-settings']],
    ['file-missing', "The model file couldn't be opened.", ['switch-model']],
    ['drive-away', "This model is on a drive that isn't connected.", ['switch-model', 'try-again']],
    ['damaged', 'This model file looks damaged or incomplete.', ['switch-model']],
    ['out-of-memory', "There isn't enough memory to load this model. A shorter context length in its settings (Assistant settings → Local models) often helps.", ['switch-model', 'try-again']],
  ])('%s says one plain line, keeps the engine words under Details, and offers no pointless retry', (code, line, actions) => {
    const c = errorCardCopy('model-load', code, "engine's own words", 'local-engine')!;
    expect(c.line).toBe(line);
    expect(c.details).toBe("engine's own words");
    expect(c.actions).toEqual(actions);
  });
  it('an unrecognised load failure shows the engine\'s words as the line, never a guessed cause', () => {
    const c = errorCardCopy('model-load', 'unknown-load-failure', 'something odd', 'local-engine')!;
    expect(c.line).toBe('something odd');
    expect(c.actions).toEqual(['switch-model', 'report-bug', 'try-again']);
  });
  it('a passing engine condition keeps Try again and says the app already tried', () => {
    expect(errorCardCopy('temporary', 'load-busy', 'x', 'local-engine')!.line).toMatch(/wasn't ready\. The app tried again/);
  });
});

describe('after the model is switched', () => {
  it('an account or blocked card also offers Try again', () => {
    expect(errorCardCopy('account', 'out-of-credits', 'no funds', 'openai')!.actions).not.toContain('try-again');
    expect(errorCardCopy('account', 'out-of-credits', 'no funds', 'openai', true)!.actions.at(-1)).toBe('try-again');
    expect(errorCardCopy('blocked', 'refused', 'no', 'openai', true)!.actions).toContain('try-again');
  });
});

describe('credit held by running requests', () => {
  it('says so, while waiting and when the retries run out', () => {
    expect(errorCardCopy('temporary', 'credit-held', 'x', 'openrouter')?.line).toBe('OpenRouter credit is still held by requests that are running. The app tried again for about a minute.');
    expect(retryWaitLine('credit-held', 'openrouter', 0)).toBe('OpenRouter credit is held by running requests — trying again…');
  });
});
