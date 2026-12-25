// What the chat's red error card says and offers for a native turn that ended in
// a provider error. Pure; error-card-copy.test.ts pins every kind × code. The
// sentence names only what main KNOWS (provider-failure.ts); an 'unknown' error
// keeps the provider's own words.

import { splitEngineOutput } from '../../shared/engine-output';

/** What the card offers, in display order (Try again last, at the right). */
export type ErrorCardAction = 'open-settings' | 'add-credit' | 'billing' | 'switch-model' | 'summarise' | 'report-bug' | 'restart-engine' | 'try-again';

export interface ErrorCardCopy {
  /** The one sentence on the card. */
  line: string;
  /** The provider's exact words, folded under Details; null when `line` already is them. */
  details: string | null;
  actions: ErrorCardAction[];
}

/** The brand a person knows the provider by, from the session's provider type. */
export function providerName(providerType: string | null | undefined): string {
  switch (providerType) {
    case 'anthropic': return 'Anthropic';
    case 'openai': return 'OpenAI';
    case 'google': return 'Google';
    case 'openrouter': return 'OpenRouter';
    case 'chatgpt': return 'ChatGPT';
    case 'local-engine': return 'The local model';
    default: return 'The provider';
  }
}

/** The built-in engine, or Ollama / LM Studio / another server on this computer or network. */
function localDown(providerType: string | null | undefined): string {
  return providerType === 'local-engine' ? "The local model isn't answering" : "The local model server isn't answering";
}

/** The provider's billing page, or null (the card then offers Settings). */
export function billingUrl(providerType: string | null | undefined): string | null {
  switch (providerType) {
    case 'anthropic': return 'https://platform.claude.com/settings/billing';
    case 'openai': return 'https://platform.openai.com/settings/organization/billing/overview';
    case 'google': return 'https://aistudio.google.com/usage';
    default: return null;
  }
}

/**
 * The card for a native error with a known kind. Null when there is no kind (an
 * older host) or the card already handles the code itself.
 */
export function errorCardCopy(kind: string | null | undefined, code: string | null | undefined, message: string, providerType: string | null | undefined, modelChanged = false, onPhone = false): ErrorCardCopy | null {
  let card = cardFor(kind, code, message, providerType);
  if (card && onPhone) card = forPhone(card);
  // Cards with no Try again omit it because the same request would fail again; a different model is not that request.
  if (card && modelChanged && !card.actions.includes('try-again')) return { ...card, actions: [...card.actions, 'try-again'] };
  return card;
}

const LOCAL_PAGE = /Assistant settings → Local models/g;

// A phone has no Local models page: name the computer, and offer no button that would open another page.
function forPhone(card: ErrorCardCopy): ErrorCardCopy {
  const reword = (t: string) => t.replace(LOCAL_PAGE, 'Local models on your computer');
  const named = card.line.search(LOCAL_PAGE) !== -1;
  return {
    line: reword(card.line),
    details: card.details && reword(card.details),
    actions: named ? card.actions.filter((a) => a !== 'open-settings') : card.actions,
  };
}

function cardFor(kind: string | null | undefined, code: string | null | undefined, message: string, providerType: string | null | undefined): ErrorCardCopy | null {
  if (!kind) return null;
  // These have their own cards.
  if (code && (code.startsWith('openrouter-') || code.startsWith('chatgpt-'))) return null;
  const who = providerName(providerType);
  // A generic "The provider" reads lowercase mid-sentence, and never "Your The provider".
  const whoMid = who === 'The provider' ? 'the provider' : who;
  const yours = who === 'The provider' ? 'Your provider' : `Your ${who}`;
  const words = message.trim();
  const plain = (line: string, actions: ErrorCardAction[]): ErrorCardCopy => ({ line, details: words && words !== line ? words : null, actions });
  // Main's first line says when to come back; the provider's words follow it.
  if (code === 'long-wait') {
    const [line, ...rest] = words.split('\n');
    return { line, details: rest.join('\n') || null, actions: ['switch-model', 'try-again'] };
  }
  // Why it crashed or would not start is unknown, so Report bug stays.
  if (code === 'engine-stopped') return plain('The local engine keeps crashing.', ['switch-model', 'report-bug', 'restart-engine']);
  if (code === 'engine-start') return plain("The local engine couldn't start.", ['switch-model', 'report-bug', 'restart-engine']);
  if (code === 'no-answer') return plain(`${who} didn't answer. The app tried twice.`, ['switch-model', 'try-again']);
  switch (kind) {
    case 'temporary': {
      if (code === 'load-busy') return plain("The local engine wasn't ready. The app tried again.", ['switch-model', 'try-again']);
      // Main's sentence names the closed app; it gave up in seconds.
      if (code === 'local-app-closed') return plain(words, ['switch-model', 'try-again']);
      // Retried only twice, so no "about a minute".
      if (code === 'unfinished') return plain(`${who} didn't finish answering. The app tried again.`, ['switch-model', 'try-again']);
      const line = code === 'local-unreachable' ? `${localDown(providerType)}.`
        : code === 'overloaded' ? `${who} is overloaded right now.`
        : code === 'rate-limited' ? `${who} is limiting how fast requests can be sent right now.`
        : code === 'credit-held' ? `${who} credit is still held by requests that are running.`
        // No "check your internet": the app just did, and an offline computer gets its own card.
        : code === 'network' ? `Couldn't reach ${whoMid}.`
        : code === 'provider-timeout' || code === 'upstream-error' ? `${who} didn't finish answering.`
        : code === 'garbled-response' ? `${who} sent back a reply the app couldn't read.`
        : `${who} had a problem on its side.`;
      return plain(`${line} The app tried again for about a minute.`, ['switch-model', 'try-again']);
    }
    case 'account': {
      // No key, switched off or removed: main's own sentence already says which.
      if (code === 'not-set-up') return plain(words || `${who} isn't set up.`, ['switch-model', 'open-settings']);
      // The computer's password store: main's sentence says what to do.
      if (code === 'keychain') return plain(words || "The saved key couldn't be read.", ['open-settings', 'try-again']);
      if (code === 'key-rejected') return plain(`${who} didn't accept your API key.`, ['open-settings']);
      // ChatGPT has no key, and a 403 with no reason may be a firewall: say only that it refused.
      if (code === 'no-access' && providerType === 'chatgpt') return plain(`${who} refused this request.`, ['switch-model', 'try-again']);
      if (code === 'no-access') return plain(`${yours} key doesn't have access to this model.`, ['switch-model', 'open-settings']);
      if (code === 'model-unavailable') return plain(`${who} doesn't offer this model, or no longer does.`, ['switch-model']);
      const fix: ErrorCardAction = billingUrl(providerType) ? 'billing' : 'open-settings';
      if (code === 'spend-limit') return plain(`${who} stopped this reply: your spending limit has been reached.`, ['switch-model', fix]);
      if (code === 'quota-exhausted') return plain(`${yours} account has used up its quota.`, ['switch-model', fix]);
      if (code === 'out-of-credits') return plain(`${yours} account is out of credit.`, ['switch-model', fix]);
      return plain(`${who} refused this request because of your account.`, ['switch-model', 'open-settings']);
    }
    case 'model-load': {
      if (code === 'engine-outdated') return plain('The local engine is out of date. Update it in Assistant settings → Local models.', ['switch-model', 'open-settings']);
      // Say only what the engine's words establish; no Try again where it can't help.
      const line = code === 'newer-engine' ? "This model needs a newer version of the local engine than YouCoded has."
        : code === 'drive-away' ? "This model is on a drive that isn't connected."
        : code === 'file-missing' ? "The model file couldn't be opened."
        : code === 'not-gguf' ? "This file isn't a valid model file."
        : code === 'damaged' ? 'This model file looks damaged or incomplete.'
        : code === 'unsupported' ? "The local engine can't load this model."
        : code === 'out-of-memory' ? "There isn't enough memory to load this model. A shorter context length in its settings (Assistant settings → Local models) often helps."
        : "The model couldn't be loaded.";
      if (code === 'unknown-load-failure') return { line: words || line, details: null, actions: ['switch-model', 'report-bug', 'try-again'] };
      return plain(line, code === 'out-of-memory' || code === 'drive-away' ? ['switch-model', 'try-again'] : ['switch-model']);
    }
    case 'too-long':
      // Nothing older to summarise: a different model is the only way on.
      if (code === 'model-too-small') return plain('This model is too small: this assistant’s instructions and tools leave it too little room. Choose a bigger model.', ['switch-model']);
      if (code === 'message-too-long') return plain('What you’ve sent is too long for this model. Choose a bigger model, or start a new chat.', ['switch-model']);
      // Summarise and continue only.
      return plain(code === 'request-too-large'
        ? `This conversation's request is too large for ${whoMid} to accept.`
        : 'This conversation is too long for this model.', ['summarise']);
    case 'blocked':
      // No Try again: an unchanged request is refused again.
      return plain(`${who} refused this request under its content rules. Rewording it may help.`, ['switch-model']);
    default:
      // Unknown: the provider's words ARE the line, never a guessed cause.
    {
      const engine = splitEngineOutput(words);
      return { line: engine.line || 'The model request failed.', details: engine.output, actions: ['report-bug', 'try-again'] };
    }
  }
}

/** The thinking line while waiting to retry, naming the reason. */
export function retryWaitLine(code: string | null | undefined, providerType: string | null | undefined, secondsLeft: number): string | null {
  const who = providerName(providerType);
  const reason = code === 'local-unreachable' ? localDown(providerType)
    : code === 'overloaded' ? `${who} is overloaded`
    : code === 'rate-limited' ? `${who} is limiting requests`
    : code === 'credit-held' ? `${who} credit is held by running requests`
    : code === 'network' ? `Can't reach ${who === 'The provider' ? 'the provider' : who}`
    : code ? `${who} had a problem` : null;
  if (!reason) return null;
  return secondsLeft > 0 ? `${reason} — trying again in ${secondsLeft}s…` : `${reason} — trying again…`;
}
