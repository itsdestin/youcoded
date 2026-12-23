// ProviderRegistry: CRUD over ~/.youcoded/providers.json (secretRef pointers only, never keys), key
// management, and the model factory the harness calls. Thrown messages surface directly in the UI
// error banner, so write them in plain language that says what to do.
import { driveAwayFailure, loadFailureError } from '../engine/load-failure';
import { ulid } from 'ulid';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { bindOpenAIContinuationModel } from '../harness/openai-continuation';
import { ChatGptRequestDiagnostics } from './chatgpt-request-diagnostics';
import { localTimingsExtractor, compatibleCacheExtractor } from '../harness/pricing';
import { reasoningFieldFor, renameReasoningContentField } from '../harness/reasoning-history';
import { withPrefillProgress, type PrefillProgress } from './prefill-progress';
import type { LanguageModel } from 'ai';
import { checksKey, isDirectProvider, type DirectProviderType, type ProviderConfig, type ProviderStatus, type ModelBinding, isLocalEndpoint } from '../../shared/provider-types';
import type { LocalEngineHook } from '../engine/engine-manager';
import { slotField } from '../engine/slot-pins';
import { NativeHome } from '../native-home';
import { SecretsStore } from './secrets-store';
import type { ChatGptAuth } from './chatgpt-auth';
import { CHATGPT_CODEX_BASE_URL, CHATGPT_OFFICIAL_BASE_URL, CHATGPT_SIGN_IN_REQUIRED_MESSAGE } from './chatgpt-oauth';
import { chatGptMiddleware } from './chatgpt-model';
import { promptCacheMiddleware, type PromptCacheProvider } from './prompt-cache';
import { anthropicBodyFixup } from '../harness/reasoning/wire';
import { openRouterTurnFetch, type OpenRouterHealth } from './openrouter-health';
import { isGoogleBadKey } from './provider-failure';

const DIRECT_PROBES: Record<DirectProviderType, (key: string) => [url: string, headers?: Record<string, string>]> = {
  // Anthropic takes x-api-key, not a bearer header, and requires a version header.
  anthropic: (key) => ['https://api.anthropic.com/v1/models', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }],
  openai: (key) => ['https://api.openai.com/v1/models', { Authorization: `Bearer ${key}` }],
  google: (key) => [`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`],
};

const FILE = 'providers.json';
const BUILT_INS: ProviderConfig[] = [
  { id: 'local', type: 'local-engine', label: 'Local models (llama.cpp)', enabled: true },
  { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true },
];
const BUILT_IN_IDS = new Set(BUILT_INS.map((b) => b.id));

/** The origin a provider address points at, lower-cased; the whole text when it is not a URL,
 *  so two different unparseable strings count as different hosts and the key is dropped. */
function hostOf(address: string | undefined): string {
  if (!address) return '';
  try { return new URL(address).origin.toLowerCase(); } catch { return address.trim().toLowerCase(); }
}
// ChatGPT sign-in's row is virtual (appended by readAll), never in BUILT_INS: init() would write it to
// providers.json, shared by every instance on this machine, and older builds would show it as a stray
// API-key card with a Remove button.
const CHATGPT_ROW: ProviderConfig = { id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT Plan', enabled: true };
const VIRTUAL_IDS = new Set([CHATGPT_ROW.id]);
// Answer of upsert/remove/setKey for the virtual row: Sign out on its card is the only control.
const CHATGPT_NOT_A_KEY_MESSAGE =
  'ChatGPT is signed in through OpenAI, not with a key — use Sign out on its card.';
// Kill switch: chatgpt is null, the row is not listed, and a session bound to it fails with this.
const CHATGPT_TURNED_OFF_MESSAGE = 'ChatGPT sign-in is turned off in this build.';
/** A chat that cannot send until the provider is fixed in settings: errorCode sorts it as an account problem,
 *  so the card offers settings instead of a Try again that can only fail. */
const notSetUp = (message: string) => Object.assign(new Error(message), { errorCode: 'not-set-up' });
// Tells the Codex endpoint which app is calling: identify honestly, never as the Codex CLI.
const CHATGPT_ORIGINATOR = 'youcoded';
// OpenRouter asks apps to identify themselves and shows these on its app leaderboard
// (see docs/provider-dependencies.md).
const OPENROUTER_HEADERS = { 'HTTP-Referer': 'https://youcoded.ai', 'X-Title': 'YouCoded' };
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
// fetch() throws before sending a key with a line break or a pasted '…' in it, which would read as
// "could not be checked" and let a key that can never work be saved.
const UNSENDABLE_KEY = /[^\x20-\x7e]/;
const UNSENDABLE_KEY_ANSWER = {
  ok: false, verdict: 'rejected' as const,
  message: 'The API key has a line break or a symbol that no key contains. Copy it again.',
};
// Connection probes fail fast rather than hang the Providers panel.
const TEST_TIMEOUT_MS = 10_000;

/** How many models a /models answer lists; null when the answer is not a model list at all. */
async function modelCount(res: Response): Promise<number | null> {
  const body: any = await res.json().catch(() => null); // benign: an unreadable body is not a model list
  if (Array.isArray(body)) return body.length;
  if (!body || typeof body !== 'object') return null;
  if (Array.isArray(body.data)) return body.data.length;
  // Ollama with nothing downloaded answers {"object":"list","data":null}.
  return body.data === null || body.object === 'list' ? 0 : null;
}

interface ProvidersFile { v: 1; providers: ProviderConfig[]; }

export class ProviderRegistry {
  private diagnostics?: ChatGptRequestDiagnostics;
  constructor(private home: NativeHome, private secrets: SecretsStore,
              /** null = no local engine (unit tests). */
              private localEngine: LocalEngineHook | null = null,
              /** null = kill switch (YOUCODED_CHATGPT=0) or a unit test: the virtual row is
               *  not listed and a ChatGPT binding is refused. */
              private chatgpt: ChatGptAuth | null = null,
              /** What OpenRouter last said about a key. null (unit tests): Test reports nothing it cannot prove. */
              private health: OpenRouterHealth | null = null,
              /** Electron's userData, passed as a value so this file loads without Electron.
               *  null (unit tests): ChatGPT request diagnostics are not written. */
              private userDataDir: string | null = null) {}

  /** Runs under the file lock so two processes sharing ~/.youcoded cannot double-seed. */
  async init(): Promise<void> {
    await this.home.mutateJson(FILE, (cur) => {
      const file = (cur as ProvidersFile | null) ?? { v: 1 as const, providers: [] };
      for (const b of BUILT_INS) {
        // Never overwrite a built-in already on disk: the user may have disabled it or set a key.
        if (!file.providers.some((p) => p.id === b.id)) file.providers.push({ ...b });
      }
      return file;
    });
  }

  private readAll(): ProviderConfig[] {
    const onDisk = ((this.home.readJson(FILE) as ProvidersFile | null)?.providers) ?? [];
    if (!this.chatgpt) return onDisk;
    // LAST is load-bearing: the new-session form defaults to the first ready provider, and ChatGPT can be
    // ready with zero models (just signed in, or its list fetch failing), which greys out Create.
    // An on-disk row with the virtual id is dropped so it can neither shadow this one nor list twice.
    return [...onDisk.filter((p) => !VIRTUAL_IDS.has(p.id)), CHATGPT_ROW];
  }

  /** Config plus derived booleans for the Providers panel; never the key itself. */
  async list(): Promise<ProviderStatus[]> {
    return this.readAll().map((p) => {
      // builtIn so the panel never offers Remove.
      const builtIn = BUILT_IN_IDS.has(p.id) || VIRTUAL_IDS.has(p.id);
      const hasKey = this.secrets.has(p.secretRef);
      // Keyless: works without an API key. openai-compatible needs one only if the user saved one.
      const keyless = p.type === 'local-engine' || p.type === 'chatgpt'
        || (p.type === 'openai-compatible' && !p.secretRef);
      const ready =
        p.enabled &&
        (p.type === 'local-engine'
          ? (this.localEngine?.installed() ?? false) // installed is enough: the engine starts lazily
          : p.type === 'chatgpt'
            // A blocked account stays listed with ready:false: the card keeps Sign out while the
            // plan's models leave the picker.
            ? (this.chatgpt?.isSignedIn() ?? false)
            : keyless || hasKey);
      // `ready` deliberately ignores the stored verdict: it feeds the launch gate and model menu,
      // and a refused key must change the words, not lock the user out.
      const health = checksKey(p.type) && hasKey ? this.health?.get(p.secretRef) : undefined;
      return { ...p, builtIn, hasKey, ready, ...(health ? { health } : {}) };
    });
  }

  /** Create or update an entry; returns its id. Picks ProviderConfig keys explicitly: a caller may
   *  hand back a ProviderStatus row, and spreading it would persist builtIn/hasKey/ready.
   *  Pinned by tests/provider-registry.test.ts. */
  async upsert(input: Omit<ProviderConfig, 'id'> & { id?: string }): Promise<string> {
    const id = input.id ?? ulid();
    // Never written to disk (see CHATGPT_ROW), by id or by type.
    if (VIRTUAL_IDS.has(id) || input.type === 'chatgpt') throw new Error(CHATGPT_NOT_A_KEY_MESSAGE);
    let droppedKeyRef: string | undefined;
    await this.home.mutateJson(FILE, (cur) => {
      const file = (cur as ProvidersFile | null) ?? { v: 1 as const, providers: [] };
      const existing = file.providers.find((p) => p.id === id);
      // Input crosses IPC, so the TS types guarantee nothing at runtime.
      if (!existing && (!input.type || !input.label)) {
        throw new Error('A new provider needs a type and a name.');
      }
      // Callable by the renderer and a paired phone, and the saved key is sent to the row's baseUrl. So
      // secretRef never comes from the caller, built-ins keep their address, and moving a row to a
      // different host or service drops its key. Omitted fields keep the on-disk value (partial updates).
      const builtIn = BUILT_IN_IDS.has(id);
      const type = input.type ?? existing?.type;
      // A direct service has its own fixed address, so a custom one must not carry over to it.
      const nextBaseUrl = builtIn ? existing?.baseUrl : isDirectProvider(type) ? undefined : (input.baseUrl ?? existing?.baseUrl);
      let nextSecretRef = existing?.secretRef;
      if (existing?.secretRef && (type !== existing.type
        // A direct service never reads the address, so an old one left on its row moves nothing.
        || (!isDirectProvider(type) && nextBaseUrl !== existing.baseUrl && hostOf(nextBaseUrl) !== hostOf(existing.baseUrl)))) {
        droppedKeyRef = existing.secretRef;
        nextSecretRef = undefined;
      }
      const next: ProviderConfig = {
        id,
        type,
        label: input.label ?? existing?.label,
        baseUrl: nextBaseUrl,
        secretRef: nextSecretRef,
        enabled: input.enabled ?? existing?.enabled ?? true,
        // A row edit must not forget how it was connected (unless its key was just dropped).
        ...(existing?.connectedVia && nextSecretRef ? { connectedVia: existing.connectedVia } : {}),
      };
      if (existing) {
        file.providers = file.providers.map((p) => (p.id === id ? next : p));
      } else {
        file.providers.push(next);
      }
      return file;
    });
    // Outside the file lock (two stores, two locks, as in remove()): erase the old host's key.
    if (droppedKeyRef) {
      await this.secrets.delete(droppedKeyRef);
      this.health?.clear(droppedKeyRef);
    }
    return id;
  }

  async remove(id: string): Promise<void> {
    if (VIRTUAL_IDS.has(id)) throw new Error(CHATGPT_NOT_A_KEY_MESSAGE);
    const builtIn = BUILT_INS.find((b) => b.id === id);
    if (builtIn) {
      throw new Error(`${builtIn.label} is a built-in provider and cannot be removed.`);
    }
    // Secret first: the reverse order could orphan an unreachable ciphertext blob. Two stores, two
    // locks, so a concurrent setKey can still orphan one; the cost is a dead entry, never a wrong key.
    const entry = this.readAll().find((p) => p.id === id);
    if (entry?.secretRef) await this.secrets.delete(entry.secretRef);
    if (entry?.secretRef) this.health?.clear(entry.secretRef);
    await this.home.mutateJson(FILE, (cur) => {
      const file = (cur as ProvidersFile | null) ?? { v: 1 as const, providers: [] };
      file.providers = file.providers.filter((p) => p.id !== id);
      return file;
    });
  }

  /** Saves or rotates a key. Rotation reuses the secretRef, so the pointer is never rewritten. */
  async setKey(id: string, plaintext: string, via: 'key' | 'browser' = 'key'): Promise<void> {
    if (VIRTUAL_IDS.has(id)) throw new Error(CHATGPT_NOT_A_KEY_MESSAGE);
    const entry = this.readAll().find((p) => p.id === id);
    if (!entry) {
      throw new Error(`Provider '${id}' is not configured.`);
    }
    const ref = await this.secrets.set(plaintext, entry.secretRef);
    // A new key voids the old verdict: drop it, or adopt the check just run on this exact key.
    this.health?.adoptOrClear(ref, plaintext);
    // Mutate the LIVE entry inside the lock: writing back the snapshot read above would undo a
    // concurrent edit (label, disable).
    let found = false;
    await this.home.mutateJson(FILE, (cur) => {
      const file = (cur as ProvidersFile | null) ?? { v: 1 as const, providers: [] };
      const live = file.providers.find((p) => p.id === id);
      if (live) {
        live.secretRef = ref;
        // The OpenRouter sign-in card offers only the way the user connected; other key rows
        // are always pasted.
        if (live.type === 'openrouter') live.connectedVia = via;
        found = true;
      }
      return file;
    });
    if (!found) {
      // Removed concurrently: delete the just-written secret so it is not orphaned.
      try { await this.secrets.delete(ref); } catch { /* best effort */ }
      throw new Error(`Provider '${id}' is not configured.`);
    }
  }

  /** A provider's saved key, for the catalog's /models ask on a custom endpoint. Never throws:
   *  missing or undecryptable answers undefined. */
  async endpointKey(id: string): Promise<string | undefined> {
    try {
      const p = this.readAll().find((x) => x.id === id);
      return p ? await this.keyFor(p) : undefined;
    } catch { return undefined; }
  }

  /** Every row of one service type, in file order (disabled ones included — the caller picks).
   *  WHY public + never throwing (media design §2): the media runner chooses the paying account
   *  deterministically from these rows and must get "none" rather than an exception. */
  rowsOfType(type: ProviderConfig['type']): ProviderConfig[] {
    try { return this.readAll().filter((p) => p.type === type).map((p) => ({ ...p })); } catch { return []; }
  }

  /** The saved key for a row id (same contract as endpointKey, under the name media uses).
   *  Never throws: a missing row, no key or an undecryptable store all answer undefined.
   *  `undefined` NEVER means "free to call": media callers must treat it as "no usable account"
   *  and show the not-set-up notice, not try the provider without a key. */
  async keyForRow(id: string): Promise<string | undefined> {
    return this.endpointKey(id);
  }

  /** For a watcher that must tell "gone" from "could not read": undefined only when the row or
   *  its saved key is absent; a failed read throws. */
  async savedKey(id: string): Promise<string | undefined> {
    const p = this.readAll().find((x) => x.id === id);
    return p ? this.keyFor(p) : undefined;
  }

  private async keyFor(p: ProviderConfig): Promise<string | undefined> {
    if (!p.secretRef) return undefined;
    // The AI SDK factories read undefined as "no key configured".
    return (await this.secrets.get(p.secretRef)) ?? undefined;
  }

  /** A direct key's chat requests also say what the key is worth, or Settings keeps reading "Connected" for one
   *  chat has just refused (OpenRouter does the same in openRouterTurnFetch). */
  private keyVerdictFetch(ref: string | undefined, key: string, google = false): typeof fetch {
    // A chat keeps the key it started with: once that key is replaced, its answers say nothing about the new one.
    return (async (input: any, init?: any) => {
      const res = await fetch(input, init);
      if (ref && this.health?.isReplaced(ref, key)) return res;
      // Google answers a mistyped key with 400, not 401.
      const refused = res.status === 401 || (google && res.status === 400
        // benign: a body that is not JSON is not Google's bad-key shape
        && isGoogleBadKey(await res.clone().json().catch(() => null)));
      if (ref && refused) this.health?.recordCheck(ref, key, 'rejected');
      // A reply that got through clears a refusal; nothing else needs writing on every turn.
      else if (ref && res.ok && this.health?.get(ref)?.verdict === 'rejected') this.health.recordCheck(ref, key, 'verified');
      return res;
    }) as typeof fetch;
  }

  /** THE factory. `serialToolCalls` applies to local-engine only. `cacheKey` (harness session id)
   *  drives prompt caching for chatgpt, anthropic, openrouter and openai (prompt-cache.ts).
   *  Throws plain-language errors. */
  async languageModel(
    binding: ModelBinding,
    opts?: { serialToolCalls?: boolean; onPrefillProgress?: (p: PrefillProgress) => void; cacheKey?: string; helper?: boolean },
  ): Promise<LanguageModel> {
    // Loaded on first use: importing the AI SDK and provider packages at startup slows app launch.
    const [{ createOpenAICompatible }, { createAnthropic }, { createOpenAI }, { createGoogleGenerativeAI }, { wrapLanguageModel }] = await Promise.all([
      import('@ai-sdk/openai-compatible'), import('@ai-sdk/anthropic'), import('@ai-sdk/openai'), import('@ai-sdk/google'), import('ai'),
    ]);
    // Wrap only with a cacheKey: structural tests read the inner model's `config` on the unwrapped
    // handle, and session naming (no key) must carry no cache marker.
    const cached = (provider: PromptCacheProvider, model: Parameters<typeof wrapLanguageModel>[0]['model']): LanguageModel =>
      opts?.cacheKey
        ? wrapLanguageModel({ model, middleware: promptCacheMiddleware({ provider, modelId: binding.modelId, cacheKey: opts.cacheKey }) })
        : model;
    const p = this.readAll().find((x) => x.id === binding.providerId);
    // With the kill switch on, the virtual row is absent; say so rather than "not configured".
    if (!p && VIRTUAL_IDS.has(binding.providerId)) throw notSetUp(CHATGPT_TURNED_OFF_MESSAGE);
    if (!p) throw notSetUp("This chat's provider is no longer set up.");
    // Same split as ProvidersSection: the card's button opens the tab this names.
    const tab = p.type === 'local-engine' || (p.type === 'openai-compatible' && isLocalEndpoint(p.baseUrl)) ? 'Local models' : 'Cloud providers';
    if (!p.enabled) throw notSetUp(`${p.label} is disabled in Assistant settings → ${tab}.`);

    switch (p.type) {
      case 'local-engine': {
        if (!this.localEngine) {
          throw new Error('Local models are not available yet. They arrive in a later update.');
        }
        // Boots the engine on demand; its trackedFetch keeps the idle timer honest.
        const base = await this.localEngine.ensureRunning();
        // The router scans model files only at boot, so a newer download 400s with "model not found".
        // Every local send crosses here; ensureServable re-scans once and is false only when the router
        // listed its models without this one.
        if (!(await this.localEngine.ensureServable(binding.modelId))) {
          // An unplugged drive's models are not listed either, and only need plugging in.
          const drive = await this.localEngine.awayDrive?.(binding.modelId);
          if (drive) throw loadFailureError(driveAwayFailure(drive, ''));
          throw notSetUp(
            `The local engine could not find the model file for '${binding.modelId}'. `
            + 'It may have been deleted, moved, or renamed — re-download it in Assistant settings → Local models.',
          );
        }
        // One tee'd stream yields live prefill progress and the finished reply's speed for the engine
        // card. A fetch wrapper because the SDK's stream exposes neither (prefill-progress.ts).
        const engine = this.localEngine;
        // Each chat keeps its own engine slot so chats do not re-read each other's openings; no key =
        // the shared spare slot, and a helper agent never takes a chat's slot (engine/slot-pins.ts).
        const slot = engine.slotFor?.(binding.modelId, opts?.cacheKey, opts?.helper);
        const localFetch = withPrefillProgress(
          engine.fetchImpl(),
          opts?.onPrefillProgress,
          (timings) => engine.recordReply(timings),
        );
        return createOpenAICompatible({
          name: 'local',
          baseURL: base,
          fetch: localFetch,
          // Without this a streaming OpenAI-compatible reply has no usage block: tokens read 0, starving
          // the context chip and the compaction trigger.
          includeUsage: true,
          // llama.cpp's cache_n rides the final frame and the SDK's usage drops it (cache-usage.ts).
          metadataExtractor: localTimingsExtractor,
          // The SDK takes ONE transformRequestBody, so both options share it. Attach it only when needed:
          // otherwise the body must stay byte-identical to the SDK default (provider-registry.test.ts).
          ...(opts?.serialToolCalls || opts?.onPrefillProgress || slot !== undefined
            ? {
              transformRequestBody: (b: Record<string, any>) => ({
                ...b,
                // --jinja already grammar-constrains the args. NEVER a top-level json_schema:
                // it would force JSON on every reply.
                ...(opts?.serialToolCalls ? { parallel_tool_calls: false } : {}),
                // llama.cpp-only; other servers ignore unknown body keys, so there is just no progress.
                ...(opts?.onPrefillProgress ? { return_progress: true } : {}),
                ...slotField(slot),
              }),
            }
            : {}),
        })(binding.modelId);
      }
      case 'openrouter': {
        const apiKey = await this.keyFor(p);
        if (!apiKey) throw notSetUp('OpenRouter needs an API key — add one in Assistant settings → Cloud providers.');
        const health = this.health;
        const ref = p.secretRef;
        // OpenRouter's official plug-in replays `reasoning_details` with signatures, so Claude and Gemini
        // thinking survives a tool loop; the generic OpenAI-compatible client cannot. It also reports
        // cost, serving company and cache writes (read by pricing.ts).
        const { createOpenRouter } = await import('@openrouter/ai-sdk-provider');
        return cached('openrouter', createOpenRouter({
          baseURL: p.baseUrl ?? OPENROUTER_BASE_URL,
          apiKey,
          headers: OPENROUTER_HEADERS,
          // A refused request marks the saved key rejected and ends the turn with a plain sentence. Done
          // here because only here are both the key's pointer and the real status known.
          ...(health && ref ? { fetch: openRouterTurnFetch(fetch, () => (health.isReplaced(ref, apiKey)
            ? 'openrouter-key-rejected' : health.recordTurnRejection(ref, apiKey))) } : {}),
          // NO usage flag: OpenRouter sends full usage (cost, cache writes) unasked
          // (its Usage Accounting docs).
        })(binding.modelId));
      }
      case 'openai-compatible': {
        if (!p.baseUrl) throw notSetUp(`${p.label} has no web address set.`);
        // Key optional: Ollama / LM Studio run keyless; a hosted endpoint may have one.
        const apiKey = await this.keyFor(p);
        // includeUsage: as for local-engine. metadataExtractor: DeepSeek-shaped cache hits sit outside the
        // field the SDK reads. The rename: some models read earlier thinking from `reasoning`, not
        // `reasoning_content`.
        const field = reasoningFieldFor({ providerType: 'openai-compatible', providerId: p.id, modelId: binding.modelId });
        return createOpenAICompatible({ name: p.label, baseURL: p.baseUrl, apiKey, includeUsage: true, metadataExtractor: compatibleCacheExtractor,
          ...(field === 'reasoning' ? { transformRequestBody: renameReasoningContentField } : {}) })(binding.modelId);
      }
      case 'anthropic': {
        const apiKey = await this.keyFor(p);
        if (!apiKey) throw notSetUp(`${p.label} needs an API key — add one in Assistant settings → Cloud providers.`);
        // The SDK's option schema lacks Sonnet 5.5's "off" (between_tools): anthropicBodyFixup
        // (reasoning/wire.ts) rewrites the `disabled` it is asked for.
        const send = this.keyVerdictFetch(p.secretRef, apiKey);
        return cached('anthropic', createAnthropic({
          apiKey,
          fetch: (async (input: any, init?: any) => (typeof init?.body === 'string'
            ? send(input, { ...init, body: anthropicBodyFixup(init.body, binding.modelId) })
            : send(input, init))) as typeof fetch,
        })(binding.modelId));
      }
      case 'openai': {
        const apiKey = await this.keyFor(p);
        if (!apiKey) throw notSetUp(`${p.label} needs an API key — add one in Assistant settings → Cloud providers.`);
        return cached('openai', createOpenAI({ apiKey, fetch: this.keyVerdictFetch(p.secretRef, apiKey) })(binding.modelId));
      }
      case 'google': {
        const apiKey = await this.keyFor(p);
        if (!apiKey) throw notSetUp(`${p.label} needs an API key — add one in Assistant settings → Cloud providers.`);
        return createGoogleGenerativeAI({ apiKey, fetch: this.keyVerdictFetch(p.secretRef, apiKey, true) })(binding.modelId);
      }
      case 'chatgpt': {
        // Normally the virtual row, but a corrupt providers.json could carry this type too.
        if (!this.chatgpt) throw new Error(CHATGPT_TURNED_OFF_MESSAGE);
        // Throws OpenAI's refusal or the sign-in-required sentence; the card shows it as-is.
        const acct = this.chatgpt.signedInAccount();
        const provider = createOpenAI({
          // PLACEHOLDER, never a credential. The SDK freezes apiKey at construction, so
          // ChatGptAuth.fetch() replaces the authorization header with the live token on every request.
          apiKey: 'chatgpt',
          // The official route is the public Responses API, addressed by the token alone, and refuses
          // (400) a Codex-style `originator`; the Codex endpoint wants account and client headers.
          ...(this.chatgpt.route === 'official'
            ? { baseURL: CHATGPT_OFFICIAL_BASE_URL }
            : {
                baseURL: CHATGPT_CODEX_BASE_URL,
                headers: {
                  'chatgpt-account-id': acct.accountId,
                  originator: CHATGPT_ORIGINATOR,
                  'OpenAI-Beta': 'responses=experimental',
                },
              }),
          // Binds the model to the account generation whose continuation passed the harness check;
          // auth rechecks after async serialization.
          fetch: this.chatgpt.fetch(acct),
        });
        // The middleware (chatgpt-model.ts) owns the request shape the endpoint insists on.
        // Diagnostics are profile-private (never in synced NativeHome) and must not block the model.
        try {
          if (this.userDataDir) {
            this.diagnostics ??= new ChatGptRequestDiagnostics({
              directory: join(this.userDataDir, 'private-diagnostics', 'chatgpt-cache'),
            });
          }
        } catch { /* diagnostics are optional; never log a sensitive exception */ }
        const model = wrapLanguageModel({
          model: provider.responses(binding.modelId),
          middleware: chatGptMiddleware(opts?.cacheKey, this.diagnostics),
        });
        // Read live on every dispatch, not once at construction, so a reauth or account switch is
        // never missed.
        const continuationOwner = () => this.continuationIdentity(binding);
        return bindOpenAIContinuationModel(model, continuationOwner);
      }
      default:
        // Reachable only from a corrupt providers.json.
        throw new Error(`${p.label} is a kind of provider this version of YouCoded does not know, so it cannot be used.`);
    }
  }

  /** The durable identity for OpenAI continuation state. ChatGPT adds a HASH of the account id (the raw
   *  id must never leave the process) and the durable credentialEpoch, not the per-process
   *  authGeneration, so a same-account reauth still changes it. */
  continuationIdentity(binding: ModelBinding): string {
    if (!VIRTUAL_IDS.has(binding.providerId)) return `${binding.providerId}\0${binding.modelId}`;
    if (!this.chatgpt) throw new Error(CHATGPT_TURNED_OFF_MESSAGE);
    // Signed-out and blocked throw: a dispatch or restore must see them.
    const live = this.chatgpt.signedInAccount();
    const accountFingerprint = createHash('sha256').update(live.accountId).digest('hex');
    return `${binding.providerId}\0${binding.modelId}\0${accountFingerprint}\0${live.credentialEpoch}`;
  }

  /** Re-checks the saved OpenRouter key, only when OpenRouter is on and has one, so it never asks
   *  on behalf of someone not using it. Never throws. */
  async refreshOpenRouter(): Promise<void> {
    try {
      const p = this.readAll().find((x) => x.type === 'openrouter');
      if (!p?.enabled || !this.secrets.has(p.secretRef)) return;
      await this.testConnection(p.id);
    } catch { /* a background check has no one to tell; the next one retries */ }
  }

  /** The cheapest real call per type. NEVER throws: the panel relies on { ok, message }. */
  async testConnection(id: string, candidateKey?: string): Promise<{ ok: boolean; message: string; verdict?: 'verified' | 'rejected' | 'unchecked';
    /** Custom endpoints only, when it answered: how many models it lists (null = not a model list), or the HTTP status. */
    models?: number | null; status?: number }> {
    // Everything, including the file read and injected engine calls, stays inside the try
    // so nothing throws past the contract.
    let p: ProviderConfig | undefined;
    // The saved key this check used, so its verdict can be remembered.
    let usedKey: string | undefined;
    // A key typed but not saved yet: it gets a verdict, which is never stored.
    let typed = false;
    try {
      p = this.readAll().find((x) => x.id === id);
      // Kill switch: same wording as the send path, not "not configured".
      if (!p && VIRTUAL_IDS.has(id)) return { ok: false, message: CHATGPT_TURNED_OFF_MESSAGE };
      if (!p) return { ok: false, message: `Provider '${id}' is not configured.` };
      // Hand-built probe URLs need this: `/v1//models` 404s on strict routers.
      const stripSlash = (u: string) => u.replace(/\/+$/, '');
      const needsKey = { ok: false, message: `${p.label} needs an API key — add one in Assistant settings → Cloud providers.` };
      const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
      let res: Response;
      switch (p.type) {
        case 'local-engine': {
          if (!this.localEngine?.installed()) {
            return { ok: false, message: 'The local engine is not installed yet.' };
          }
          // Boots the engine: a test should prove the whole path (idle shutdown reaps it).
          const base = await this.localEngine.ensureRunning();
          // The engine's own fetch carries its password; a plain fetch gets 401.
          res = await this.localEngine.fetchImpl()(`${stripSlash(base)}/models`, { signal });
          break;
        }
        case 'openrouter': {
          // GET /key, because the public /models list accepts any key or none.
          // `candidateKey` is checked before saving, so a typo never replaces a working key.
          let key = candidateKey?.trim();
          if (!key) {
            try {
              key = await this.keyFor(p);
            } catch (e: any) {
              // An undecryptable saved key is not a network problem: say so and leave the verdict alone.
              return { ok: false, message: e?.message ?? String(e) };
            }
          }
          if (!key) return needsKey;
          if (UNSENDABLE_KEY.test(key)) return UNSENDABLE_KEY_ANSWER;
          if (!this.health) return { ok: false, message: 'Checking OpenRouter keys is not available in this build.' };
          const saved = candidateKey === undefined && p.secretRef ? p.secretRef : undefined;
          const r = await this.health.check(p.baseUrl ?? OPENROUTER_BASE_URL, key, saved);
          return { ok: r.ok, message: r.message, verdict: r.verdict };
        }
        case 'openai-compatible': {
          if (!p.baseUrl) return { ok: false, message: `${p.label} has no web address set.` };
          // A saved key that cannot be read back must say so, not probe without it into a confusing 401.
          let key: string | undefined;
          if (p.secretRef) {
            key = await this.keyFor(p);
            if (!key) return needsKey;
            usedKey = key;
          }
          res = await fetch(`${stripSlash(p.baseUrl)}/models`, {
            headers: key ? { Authorization: `Bearer ${key}` } : undefined,
            signal,
          });
          break;
        }
        case 'anthropic':
        case 'openai':
        case 'google': {
          typed = !!candidateKey?.trim();
          const key = candidateKey?.trim() || await this.keyFor(p);
          if (!key) return needsKey;
          if (UNSENDABLE_KEY.test(key)) return UNSENDABLE_KEY_ANSWER;
          if (!typed) usedKey = key;
          const [url, headers] = DIRECT_PROBES[p.type](key);
          res = await fetch(url, { headers, signal });
          break;
        }
        case 'chatgpt': {
          // No network: a probe would spend the user's plan, and the account file has the answer.
          if (!this.chatgpt) return { ok: false, message: CHATGPT_TURNED_OFF_MESSAGE };
          const st = this.chatgpt.status();
          const ok = this.chatgpt.isSignedIn();
          const message =
            st.state === 'signed-in' ? `Signed in as ${st.email}.`
            : st.state === 'blocked' ? st.reason
            : st.state === 'waiting' ? 'Sign-in is still in progress.'
            : CHATGPT_SIGN_IN_REQUIRED_MESSAGE;
          return { ok, message };
        }
        default:
          return { ok: false, message: `${p.label} has an unknown type and cannot be tested.` };
      }
      // A refused key must still read refused after Settings reopens. A server error says nothing
      // about the key, so it is not stored.
      const remember = (verdict: 'verified' | 'rejected') => {
        if (usedKey && p?.secretRef) this.health?.recordCheck(p.secretRef, usedKey, verdict);
        return verdict;
      };
      if (res.ok) {
        return { ok: true, message: 'Connected.', ...(usedKey || typed ? { verdict: remember('verified') } : {}),
          ...(p.type === 'openai-compatible' ? { models: await modelCount(res) } : {}) };
      }
      // A custom address also reports its status, so setup can tell "something else answered" from "nothing did".
      const answered = p.type === 'openai-compatible' ? { status: res.status } : {};
      // benign: a body that is not JSON is not Google's bad-key shape; the status message below covers it
      const badGoogleKey = p.type === 'google' && res.status === 400 && isGoogleBadKey(await res.json().catch(() => null));
      // Not 403: a right key without a permission, an API switched off or a blocked region answers that too.
      if (res.status === 403) {
        // benign: with no readable body the status is all there is to say
        const body: any = await res.json().catch(() => null);
        const said = body?.error?.message ?? body?.message;
        return { ok: false, message: typeof said === 'string' && said.trim()
          ? `${p.label} refused the check. It said: “${said.trim()}”` : `${p.label} refused the check (HTTP 403).`, ...answered };
      }
      if (res.status === 401 || badGoogleKey) {
        return { ok: false, message: 'The API key was rejected — check it and try again.', ...(usedKey || typed ? { verdict: remember('rejected') } : {}), ...answered };
      }
      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        // Says nothing about the key, so setup keeps a typed or saved one (as when nothing answers). Not recorded.
        return { ok: false, message: `${p.label} couldn't be checked just now (HTTP ${res.status}). Try again in a moment.`,
          ...(usedKey || typed ? { verdict: 'unchecked' as const } : {}), ...answered };
      }
      // A mistyped path answers 404 too, so this must not read as connected.
      if (res.status === 404 && p.type === 'openai-compatible') {
        return { ok: false, message: `${p.label} returned no model list (HTTP 404). Check the address.`, ...answered };
      }
      return { ok: false, message: `The provider responded with HTTP ${res.status}.`, ...answered };
    } catch (e: any) {
      // Never throw. Only a check that sent a saved key counts as "unchecked"; recordCheck never
      // lets that overwrite a real answer.
      if (usedKey && p?.secretRef) this.health?.recordCheck(p.secretRef, usedKey, 'unchecked');
      // "fetch failed" and abort texts say nothing; other errors (a locked keychain) carry their own sentence.
      const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
      const silent = timedOut || e?.message === 'fetch failed';
      const name = p?.label ?? id;
      const advice = p?.type === 'openai-compatible' ? 'Check that it is running and the address is right.' : 'Check your internet connection.';
      const message = timedOut ? `${name} didn't answer in time. ${advice}`
        : e?.message === 'fetch failed' ? `Couldn't reach ${name}. ${advice}`
        : `Couldn't check ${name}: ${e?.message ?? String(e)}`;
      return { ok: false, message,
        // A typed key is "unchecked" (and so saved when offline) only if nothing answered at all.
        ...(usedKey || (typed && silent) ? { verdict: 'unchecked' as const } : {}) };
    }
  }
}
