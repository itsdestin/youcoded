// ProviderRegistry — CRUD over ~/.youcoded/providers.json + key management +
// the ONE factory the harness calls: languageModel(binding) -> AI SDK handle.
// (Spec §2.2. providers.json never holds keys — only secretRef pointers into
// the safeStorage-encrypted SecretsStore.)
//
// Thrown error messages here surface DIRECTLY in the UI error banner, so they
// are written as plain language telling the user what to do — not debug codes.
import { ulid } from 'ulid';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { bindOpenAIContinuationModel } from '../harness/openai-continuation';
import { ChatGptRequestDiagnostics } from './chatgpt-request-diagnostics';
import { localTimingsExtractor, compatibleCacheExtractor } from '../harness/pricing';
import { reasoningFieldFor, renameReasoningContentField } from '../harness/reasoning-history';
import { withPrefillProgress, type PrefillProgress } from './prefill-progress';
import type { LanguageModel } from 'ai';
import type { ProviderConfig, ProviderStatus, ModelBinding } from '../../shared/provider-types';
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

const FILE = 'providers.json';
const BUILT_INS: ProviderConfig[] = [
  // 'local' exists from day one so the Providers panel can show it as
  // "coming with the local engine" — Plan B flips it ready.
  { id: 'local', type: 'local-engine', label: 'Local models (llama.cpp)', enabled: true },
  { id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true },
];
const BUILT_IN_IDS = new Set(BUILT_INS.map((b) => b.id));

/** The scheme+host+port a provider address points at, lower-cased; the whole text when it is not a
 *  URL (so two different unparseable strings count as different hosts and a key is dropped). */
function hostOf(address: string | undefined): string {
  if (!address) return '';
  try { return new URL(address).origin.toLowerCase(); } catch { return address.trim().toLowerCase(); }
}
// Sign in with ChatGPT (backend design §2). This row is VIRTUAL: it is
// appended to what readAll() returns and is NEVER in BUILT_INS, because init()
// writes every BUILT_INS entry to ~/.youcoded/providers.json — a file shared
// by every instance on this machine, including Destin's built app and older
// builds, whose Providers panel would render a persisted 'chatgpt' row as a
// stray API-key card with a Remove button. Nothing on disk means nothing for
// an older build to misread and nothing for the kill switch to migrate.
const CHATGPT_ROW: ProviderConfig = { id: 'chatgpt', type: 'chatgpt', label: 'ChatGPT Plan', enabled: true };
const VIRTUAL_IDS = new Set([CHATGPT_ROW.id]);
// The one sentence upsert/remove/setKey answer for the virtual row: there is no
// key to save and no entry to delete — the card's Sign out is the only control.
const CHATGPT_NOT_A_KEY_MESSAGE =
  'ChatGPT is signed in through OpenAI, not with a key — use Sign out on its card.';
// Kill switch (§6): the registry is constructed with chatgpt = null, the row
// is not appended, and a session already bound to a ChatGPT model fails its
// next turn with this.
const CHATGPT_TURNED_OFF_MESSAGE = 'ChatGPT sign-in is turned off in this build.';
// The Codex endpoint wants to know which app is talking; 'youcoded' is us,
// never the Codex CLI's own string (the investigation's rule: identify honestly).
const CHATGPT_ORIGINATOR = 'youcoded';
// OpenRouter asks apps to identify themselves (provider-dependencies.md entry).
// OpenRouter shows these on its app leaderboard. youcoded.ai is the real domain
// (bought 2026-09-03); the earlier youcoded.app placeholder was never ours.
const OPENROUTER_HEADERS = { 'HTTP-Referer': 'https://youcoded.ai', 'X-Title': 'YouCoded' };
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
// Connection probes should fail fast, not hang the Providers panel.
const TEST_TIMEOUT_MS = 10_000;

interface ProvidersFile { v: 1; providers: ProviderConfig[]; }

export class ProviderRegistry {
  private diagnostics?: ChatGptRequestDiagnostics;
  constructor(private home: NativeHome, private secrets: SecretsStore,
              /** Plan B injects the EngineManager hook; null keeps the Plan A
               *  "coming in a later update" behavior (also what unit tests
               *  without an engine use). */
              private localEngine: LocalEngineHook | null = null,
              /** Sign in with ChatGPT. null = the kill switch (YOUCODED_CHATGPT=0)
               *  or a unit test without it: the virtual row is not listed and a
               *  ChatGPT binding is refused with a plain sentence. */
              private chatgpt: ChatGptAuth | null = null,
              /** What OpenRouter last said about this profile's key
               *  (connection-trust §3.1). null = a unit test without it: the
               *  OpenRouter Test falls back to reporting nothing it can't prove. */
              private health: OpenRouterHealth | null = null,
              /** The profile folder (Electron's userData). WHY a value, not `app.getPath` (2026-09-29
               *  one-core R1): this file must load without Electron. null = a unit test without it:
               *  ChatGPT request diagnostics are simply not written. */
              private userDataDir: string | null = null) {}

  /** Seed the built-in entries. Runs under the file lock so two processes
   *  (dev instance + built app share ~/.youcoded) can't double-seed. */
  async init(): Promise<void> {
    await this.home.mutateJson(FILE, (cur) => {
      const file = (cur as ProvidersFile | null) ?? { v: 1 as const, providers: [] };
      for (const b of BUILT_INS) {
        // Idempotent: only add a built-in that isn't already on disk, and never
        // overwrite one that is — the user may have disabled it or set a key.
        if (!file.providers.some((p) => p.id === b.id)) file.providers.push({ ...b });
      }
      return file;
    });
  }

  private readAll(): ProviderConfig[] {
    const onDisk = ((this.home.readJson(FILE) as ProvidersFile | null)?.providers) ?? [];
    if (!this.chatgpt) return onDisk;
    // The virtual row goes LAST, and that position is load-bearing. The
    // new-session form defaults to the FIRST ready provider, and ChatGPT's
    // model list is cache-first: for the first seconds after signing in — and
    // indefinitely while the manifest fetch keeps failing (offline, or a 401)
    // — the plan is "ready" with zero models. First position would make that
    // the default pick, and Create would sit greyed out with nothing said,
    // even though the user's OpenRouter models are one dropdown away. Last
    // means the user only lands on the plan by choosing it.
    // (It used to go first so an id-only model lookup would prefer the plan's
    // row when an OpenAI-key provider lists the same id. That is handled on
    // its own in the renderer's resolveProviderType, which explicitly prefers
    // providerId === 'chatgpt' before any first-match fallback.)
    // Any on-disk row with the virtual id is dropped, so a file written by a
    // buggy build can never shadow the live one or list it twice.
    return [...onDisk.filter((p) => !VIRTUAL_IDS.has(p.id)), CHATGPT_ROW];
  }

  /**
   * Status rows for the Providers panel: config + derived booleans, never the
   * key itself (only the opaque secretRef pointer rides along).
   */
  async list(): Promise<ProviderStatus[]> {
    return this.readAll().map((p) => {
      // The virtual ChatGPT row reports builtIn so the panel never offers Remove.
      const builtIn = BUILT_IN_IDS.has(p.id) || VIRTUAL_IDS.has(p.id);
      const hasKey = this.secrets.has(p.secretRef);
      // "Keyless" = a type that can work without an API key: the local engine
      // never needs one, ChatGPT signs in instead of keying, and an
      // openai-compatible endpoint (Ollama, LM Studio) only needs one when the
      // user saved one.
      const keyless = p.type === 'local-engine' || p.type === 'chatgpt'
        || (p.type === 'openai-compatible' && !p.secretRef);
      const ready =
        p.enabled &&
        (p.type === 'local-engine'
          ? (this.localEngine?.installed() ?? false) // ready = engine installed (running is lazy)
          : p.type === 'chatgpt'
            // ready = signed in and not blocked (§4.6: a blocked account stays
            // listed with ready:false, so the card keeps its Sign out while the
            // plan's models leave the picker).
            ? (this.chatgpt?.isSignedIn() ?? false)
            : keyless || hasKey);
      // The stored verdict rides along read-only (never decrypts — see
      // OpenRouterHealth.get). `ready` deliberately ignores it: `ready` feeds
      // the launch gate and the model menu, and a refused key must change the
      // WORDS, not lock the user out (§3.1).
      // Every key type with a checkable key remembers its last check (custom-providers): a refused
      // OpenAI key used to read "Connected" again after Settings was reopened.
      const remembers = p.type === 'openrouter' || p.type === 'anthropic' || p.type === 'openai'
        || p.type === 'google' || p.type === 'openai-compatible';
      const health = remembers && hasKey ? this.health?.get(p.secretRef) : undefined;
      return { ...p, builtIn, hasKey, ready, ...(health ? { health } : {}) };
    });
  }

  /**
   * Create or update a provider entry. Returns the entry's id.
   *
   * IMPORTANT: picks ProviderConfig keys EXPLICITLY (id/type/label/baseUrl/
   * secretRef/enabled). A renderer may hand back a ProviderStatus row from
   * list(); spreading it would persist the derived fields (builtIn/hasKey/
   * ready) into providers.json — the exact bug the ProviderStatus doc warns
   * about. Pinned by tests/provider-registry.test.ts.
   */
  async upsert(input: Omit<ProviderConfig, 'id'> & { id?: string }): Promise<string> {
    const id = input.id ?? ulid();
    // The virtual row is never written to disk (see CHATGPT_ROW) — neither by
    // its id nor by its type, which would be the same stray-card bug.
    if (VIRTUAL_IDS.has(id) || input.type === 'chatgpt') throw new Error(CHATGPT_NOT_A_KEY_MESSAGE);
    let droppedKeyRef: string | undefined;
    await this.home.mutateJson(FILE, (cur) => {
      const file = (cur as ProvidersFile | null) ?? { v: 1 as const, providers: [] };
      const existing = file.providers.find((p) => p.id === id);
      // The IPC boundary makes this input untrusted at runtime — the TS types
      // can't stop a renderer from sending a bare `{ enabled: true }`.
      if (!existing && (!input.type || !input.label)) {
        throw new Error('A new provider needs at least a type and a label.');
      }
      // Field-by-field merge: an omitted field keeps the on-disk value, so a
      // partial update (e.g. a label-only edit from the Providers panel) can't
      // wipe the baseUrl or secretRef.
      // WHY (security hardening 2026-10-30, secrets audit F7): this call is reachable from the
      // renderer and from a paired phone, and a saved key is sent to whatever baseUrl the row holds
      // (the connection test sends `Authorization: Bearer <key>` there). So:
      //  - secretRef is NEVER taken from the caller. A new row starts with none (setKey makes it);
      //    an existing row keeps its own. Otherwise a caller could point a row at another row's key.
      //  - the built-in OpenRouter / local rows keep their fixed address.
      //  - if an existing row's address moves to a DIFFERENT host, the saved key is dropped: it was
      //    given to the old host, so the person must paste it again for the new one (the form's
      //    normal "key typed" step then saves it). A same-host edit (path change, label) keeps it.
      const builtIn = BUILT_IN_IDS.has(id);
      const nextBaseUrl = builtIn ? existing?.baseUrl : (input.baseUrl ?? existing?.baseUrl);
      let nextSecretRef = existing?.secretRef;
      if (existing?.secretRef && nextBaseUrl !== existing.baseUrl && hostOf(nextBaseUrl) !== hostOf(existing.baseUrl)) {
        droppedKeyRef = existing.secretRef;
        nextSecretRef = undefined;
      }
      const next: ProviderConfig = {
        id,
        type: input.type ?? existing?.type,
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
    // Outside the file lock (two stores, two locks — same order remove() uses): erase the key that
    // belonged to the old host so it cannot be used against the new one.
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
    // Delete the secret FIRST: if the entry filter succeeded but the secret
    // delete failed, we'd have an orphaned ciphertext blob with no pointer to
    // it — unreachable forever. The other order just leaves a re-deletable row.
    // Residual TOCTOU window: the secret store and providers.json are two
    // stores with two separate locks, so a concurrent setKey between the
    // delete and the filter below can still orphan a blob. Accepted for
    // Plan A — the cost is one dead ciphertext entry, never a wrong key.
    const entry = this.readAll().find((p) => p.id === id);
    if (entry?.secretRef) await this.secrets.delete(entry.secretRef);
    if (entry?.secretRef) this.health?.clear(entry.secretRef);
    await this.home.mutateJson(FILE, (cur) => {
      const file = (cur as ProvidersFile | null) ?? { v: 1 as const, providers: [] };
      file.providers = file.providers.filter((p) => p.id !== id);
      return file;
    });
  }

  /** Save (or rotate) a provider's API key. Rotation reuses the existing
   *  secretRef so the providers.json pointer never needs rewriting. */
  async setKey(id: string, plaintext: string, via: 'key' | 'browser' = 'key'): Promise<void> {
    if (VIRTUAL_IDS.has(id)) throw new Error(CHATGPT_NOT_A_KEY_MESSAGE);
    const entry = this.readAll().find((p) => p.id === id);
    if (!entry) {
      throw new Error(`Provider '${id}' is not configured.`);
    }
    const ref = await this.secrets.set(plaintext, entry.secretRef);
    // A new key makes the old verdict meaningless: drop it (or adopt the check
    // the Connect dialog just ran on this exact key) before anything reads it. Every key type has a
    // stored verdict now, so every type clears it.
    this.health?.adoptOrClear(ref, plaintext);
    // Persist the pointer by mutating the LIVE entry inside the file lock —
    // NOT by writing back the snapshot read above. A snapshot write would
    // silently undo any concurrent edit (label change, disable) that landed
    // between our read and this write (classic TOCTOU).
    let found = false;
    await this.home.mutateJson(FILE, (cur) => {
      const file = (cur as ProvidersFile | null) ?? { v: 1 as const, providers: [] };
      const live = file.providers.find((p) => p.id === id);
      if (live) {
        live.secretRef = ref;
        // WHY (card #236): remember HOW it was connected so the sign-in card offers only that way back.
        // Only OpenRouter has two ways in; other key rows are always pasted.
        if (live.type === 'openrouter') live.connectedVia = via;
        found = true;
      }
      return file;
    });
    if (!found) {
      // The entry was removed concurrently. Clean up the secret we just wrote
      // so it doesn't become an orphaned ciphertext blob — best-effort only,
      // the user-facing error below is what matters.
      try { await this.secrets.delete(ref); } catch { /* best effort */ }
      throw new Error(`Provider '${id}' is not configured.`);
    }
  }

  /** The saved key for a provider id, for the model catalog's own /models request on a custom
   *  endpoint. Never throws: a missing provider, no key, or an undecryptable store all answer
   *  undefined, and the catalog then asks without a key. */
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

  private async keyFor(p: ProviderConfig): Promise<string | undefined> {
    if (!p.secretRef) return undefined;
    // SecretsStore.get returns null for missing/undecryptable — normalize to
    // undefined so the AI SDK factories treat it as "no key configured".
    return (await this.secrets.get(p.secretRef)) ?? undefined;
  }

  /** THE factory. Throws plain-language errors — they surface in the UI error banner.
   *  `opts.serialToolCalls` is honored ONLY on the local-engine branch —
   *  cloud providers handle parallel tool calls fine and ignore it.
   *  `opts.cacheKey` (the harness session id) is honored on four branches:
   *  chatgpt (the endpoint's prompt_cache_key), anthropic (cache_control
   *  markers), openrouter (session_id pin + cache_control for Claude
   *  models) and openai (prompt_cache_key) — see prompt-cache.ts. A caller without one gets none of them. */
  async languageModel(
    binding: ModelBinding,
    opts?: { serialToolCalls?: boolean; onPrefillProgress?: (p: PrefillProgress) => void; cacheKey?: string; helper?: boolean },
  ): Promise<LanguageModel> {
    // WHY (launch speed, 2026-12-01): the AI SDK and the four provider packages were loaded at every
    // app start (~80 ms on a PC, more on the phone). This method is already async and runs when a
    // chat (or the namer) first needs a model, so they load here on first use and are kept.
    // The names match the old top-of-file imports so the code below is unchanged.
    const [{ createOpenAICompatible }, { createAnthropic }, { createOpenAI }, { createGoogleGenerativeAI }, { wrapLanguageModel }] = await Promise.all([
      import('@ai-sdk/openai-compatible'), import('@ai-sdk/anthropic'), import('@ai-sdk/openai'), import('@ai-sdk/google'), import('ai'),
    ]);
    // WHY wrap only with a cacheKey: the registry's structural tests reach the
    // inner SDK model's `config` (metadataExtractor, transformRequestBody) on
    // the unwrapped handle, and the one caller without a key — session naming —
    // is exactly the one-shot request that must carry no cache marker.
    const cached = (provider: PromptCacheProvider, model: Parameters<typeof wrapLanguageModel>[0]['model']): LanguageModel =>
      opts?.cacheKey
        ? wrapLanguageModel({ model, middleware: promptCacheMiddleware({ provider, modelId: binding.modelId, cacheKey: opts.cacheKey }) })
        : model;
    const p = this.readAll().find((x) => x.id === binding.providerId);
    // Kill switch (§6): with chatgpt null the virtual row is not in readAll(),
    // so a session still bound to it would otherwise read "not configured" —
    // say what actually happened instead.
    if (!p && VIRTUAL_IDS.has(binding.providerId)) throw new Error(CHATGPT_TURNED_OFF_MESSAGE);
    if (!p) throw new Error(`Provider '${binding.providerId}' is not configured.`);
    if (!p.enabled) throw new Error(`${p.label} is disabled in Assistant settings → Cloud providers.`);

    switch (p.type) {
      case 'local-engine': {
        if (!this.localEngine) {
          throw new Error('Local models are not available yet — the local engine ships in a later update.');
        }
        // ensureRunning boots the engine on demand (idle-stopped or first use)
        // and its trackedFetch keeps the idle timer honest for every request.
        const base = await this.localEngine.ensureRunning();
        // The router discovers GGUFs at BOOT and re-scans only when asked, so a
        // model downloaded since then is a selectable picker row (K2's listing
        // union) that the router has never heard of — the send 400s with
        // "model not found", which reads as "your download is corrupt". This is
        // the ONE chokepoint every local send crosses (create, mid-session swap,
        // remote, retry): ensureServable re-scans once and only reports false on
        // a positive "the router listed its models and yours was not among
        // them". A localhost GET against a multi-second generation is free.
        if (!(await this.localEngine.ensureServable(binding.modelId))) {
          throw new Error(
            `The local engine could not find the model file for '${binding.modelId}'. `
            + 'It may have been deleted, moved, or renamed — re-download it in Assistant settings → Local models.',
          );
        }
        // The local stream tap does two jobs off ONE tee'd copy: live prefill
        // progress (llama.cpp `return_progress`, only when someone is watching
        // it) and the finished reply's speed, which is read off the final frame
        // and pushed to the engine card's fact line. The second consumer is
        // always present, so unlike before this wraps on every local send —
        // that is the cost of the card knowing how fast the last reply ran. See
        // prefill-progress.ts for why this rides a fetch wrapper rather than the
        // SDK's stream.
        const engine = this.localEngine;
        // Each chat keeps its own engine slot, so chats stop re-reading each
        // other's openings (engine/slot-pins.ts); no key = the shared spare slot.
        // `helper`: a helper agent never takes a chat's slot (slot-pins.ts).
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
          // Fix: without this the SDK omits `stream_options:{include_usage:true}`
          // and an OpenAI-compatible STREAMING response carries no usage block at
          // all — every turn reported inputTokens:0 and fell back to a chars/4
          // guess for output. That silently starved both the context chip and the
          // compaction trigger, which is fed the same number (Destin, 2026-07-28).
          includeUsage: true,
          // llama.cpp's `timings.cache_n` (prompt tokens reused from the KV
          // cache) rides the final frame; the SDK's usage never sees it. This
          // is how a local step learns whether its prefix stayed still — see
          // cache-usage.ts.
          metadataExtractor: localTimingsExtractor,
          // Serial-only for small local models: llama-server honors
          // parallel_tool_calls:false; --jinja already grammar-constrains the args.
          // NEVER a top-level json_schema — that would force JSON on every reply.
          // Only attach the hook when serialToolCalls is requested so unconstrained
          // local models keep the SDK's default (parallel-capable) body untouched.
          // ONE transformRequestBody for BOTH hooks — the SDK accepts a single
          // function, so two `...(cond ? {transformRequestBody} : {})` spreads
          // would silently overwrite each other. Still attached only when
          // something actually needs it: with none of them set (no slot = a fake engine) the request body
          // must stay byte-identical to the SDK's default (pinned by
          // provider-registry.test.ts).
          ...(opts?.serialToolCalls || opts?.onPrefillProgress || slot !== undefined
            ? {
              transformRequestBody: (b: Record<string, any>) => ({
                ...b,
                // llama-server honors parallel_tool_calls:false; --jinja already
                // grammar-constrains the args. NEVER a top-level json_schema —
                // that would force JSON on every reply.
                ...(opts?.serialToolCalls ? { parallel_tool_calls: false } : {}),
                // llama.cpp-specific. An OpenAI-compatible server that doesn't
                // know it (LM Studio, a remote endpoint) ignores unknown body
                // keys, so this degrades to "no progress reported" rather than
                // failing the request.
                ...(opts?.onPrefillProgress ? { return_progress: true } : {}),
                ...slotField(slot),
              }),
            }
            : {}),
        })(binding.modelId);
      }
      case 'openrouter': {
        const apiKey = await this.keyFor(p);
        if (!apiKey) throw new Error('OpenRouter needs an API key — add one in Assistant settings → Cloud providers.');
        const health = this.health;
        const ref = p.secretRef;
        // WHY the official plug-in (plan §0/§1d, 2026-12-18): it reads and replays OpenRouter's
        // `reasoning_details` WITH their signatures, so Claude and Gemini thinking survives a tool loop through
        // OpenRouter; the generic OpenAI-compatible client could not. It also reports the dollar cost, the
        // serving company and cache writes itself, so the hand-written metadata extractor is gone from this
        // route (pricing.ts reads the plug-in's `openrouter.usage.cost` / `openrouter.provider`; cache writes
        // arrive in the SDK's own usage). Request headers are unchanged.
        const { createOpenRouter } = await import('@openrouter/ai-sdk-provider');
        return cached('openrouter', createOpenRouter({
          baseURL: p.baseUrl ?? OPENROUTER_BASE_URL,
          apiKey,
          headers: OPENROUTER_HEADERS,
          // Connection-trust §3.1 write point 4: a refused request marks the saved key rejected, so Settings
          // stops saying Connected, and ends the turn with a plain sentence the chat card can act on. Here —
          // not where the turn's error is emitted — because only here are the key's pointer and the real
          // status both known, and specialist sessions' requests pass through here too.
          ...(health && ref ? { fetch: openRouterTurnFetch(fetch, () => health.recordTurnRejection(ref, apiKey)) } : {}),
          // NO usage flag: OpenRouter includes full usage details (cost, cache writes) on every response
          // without being asked (its Usage Accounting docs, fetched 2026-08-27). The plug-in's default
          // "compatible" mode sends no stream_options, exactly as the previous client did.
        })(binding.modelId));
      }
      case 'openai-compatible': {
        if (!p.baseUrl) throw new Error(`${p.label} has no endpoint URL configured.`);
        // Key is OPTIONAL here: Ollama / LM Studio run keyless; a hosted
        // compatible endpoint may have one saved.
        const apiKey = await this.keyFor(p);
        // includeUsage: same reason as the local-engine branch. A server that
        // doesn't understand stream_options ignores it (it's standard OpenAI), so
        // this degrades to the previous no-usage behavior rather than failing.
        // metadataExtractor: DeepSeek-shaped endpoints report cache hits outside
        // the field the SDK reads (pricing.ts compatibleCacheExtractor), so
        // without it their reuse counted as 0 and was billed at the input rate.
        // WHY the rename (thinking rule 5): the client writes earlier thinking into `reasoning_content`; models
        // that read `reasoning` (gpt-oss, Cerebras, or whatever the catalog's `interleaved` names) get it there.
        const field = reasoningFieldFor({ providerType: 'openai-compatible', providerId: p.id, modelId: binding.modelId });
        return createOpenAICompatible({ name: p.label, baseURL: p.baseUrl, apiKey, includeUsage: true, metadataExtractor: compatibleCacheExtractor,
          ...(field === 'reasoning' ? { transformRequestBody: renameReasoningContentField } : {}) })(binding.modelId);
      }
      case 'anthropic': {
        const apiKey = await this.keyFor(p);
        if (!apiKey) throw new Error(`${p.label} needs an API key — add one in Assistant settings → Cloud providers.`);
        // Sonnet 5.5's "off" is `thinking:{type:"between_tools"}`, which the SDK's option schema lacks: the SDK is asked
        // for `disabled` and the body is corrected here (reasoning/wire.ts anthropicBodyFixup). Other models pass untouched.
        return cached('anthropic', createAnthropic({
          apiKey,
          fetch: (async (input: any, init?: any) => (typeof init?.body === 'string'
            ? fetch(input, { ...init, body: anthropicBodyFixup(init.body, binding.modelId) })
            : fetch(input, init))) as typeof fetch,
        })(binding.modelId));
      }
      case 'openai': {
        const apiKey = await this.keyFor(p);
        if (!apiKey) throw new Error(`${p.label} needs an API key — add one in Assistant settings → Cloud providers.`);
        // cached(): the per-session prompt_cache_key (prompt-cache.ts).
        return cached('openai', createOpenAI({ apiKey })(binding.modelId));
      }
      case 'google': {
        const apiKey = await this.keyFor(p);
        if (!apiKey) throw new Error(`${p.label} needs an API key — add one in Assistant settings → Cloud providers.`);
        return createGoogleGenerativeAI({ apiKey })(binding.modelId);
      }
      case 'chatgpt': {
        // Backend design §4.1. A row of this type only reaches here through
        // the virtual row, but a corrupt providers.json could carry one too —
        // the null check covers both.
        if (!this.chatgpt) throw new Error(CHATGPT_TURNED_OFF_MESSAGE);
        // Throws the sign-in-required sentence when signed out, or OpenAI's own
        // refusal when the account is blocked — both render on the card as-is.
        const acct = this.chatgpt.signedInAccount();
        const provider = createOpenAI({
          // PLACEHOLDER, never a credential. modelFactory runs once per turn
          // and a turn is many steps; the SDK freezes apiKey into its header
          // closure at construction, so the real bearer is never given to it.
          // ChatGptAuth.fetch() REPLACES the authorization header on every
          // request with the live token (refreshing when needed) — pinned:
          // 'Bearer chatgpt' never reaches the network.
          apiKey: 'chatgpt',
          // WHY two shapes: the official route (OpenAI's own Sign in with
          // ChatGPT) is the public Responses API, addressed by the token alone;
          // the Codex endpoint wants its account and client headers. The
          // official endpoint REFUSED a Codex-style `originator` (400, measured
          // 2026-10-05), so it gets none of them.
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
          // Bind the SDK model to the account generation whose continuation
          // passed the harness check; auth rechecks after async serialization.
          fetch: this.chatgpt.fetch(acct),
        });
        // The middleware (chatgpt-model.ts) owns the request shape the endpoint
        // insists on: store:false, instructions, encrypted reasoning, the cache
        // key, and streaming for the one caller that would not.
        // WHY: profile-private diagnostics must never enter synced NativeHome.
        // Even profile-path lookup failure must not prevent model construction.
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
        // WHY: continuationIdentity() is the ONE place this string is built
        // (cache-stage4-architecture.md "Identity strings") — read live state
        // on every dispatch/acceptance, not only once when this turn's model
        // was constructed, so a same-account reauth or an account switch is
        // never missed. The future restore path calls the same method, so
        // the two can never disagree.
        const continuationOwner = () => this.continuationIdentity(binding);
        return bindOpenAIContinuationModel(model, continuationOwner);
      }
      default:
        // Unreachable with the current ProviderType union, but a corrupt
        // providers.json could hold anything — fail with a real message.
        throw new Error(`${p.label} has an unknown type and cannot be used.`);
    }
  }

  /**
   * THE one durable identity string for OpenAI continuation state (cache
   * stage 4, Task 1). Non-ChatGPT bindings need no account context: provider
   * + model IS the identity. ChatGPT additionally needs to know WHICH signed
   * -in account and credential era produced the ciphertext, so a restored
   * manifest is never applied against a different account's tokens — but the
   * raw account id must never leave this process (it would be a stable,
   * unhashed identifier sitting in a private-but-not-secret file), so only
   * its hash travels. `credentialEpoch` (durable, minted per sign-in) — NOT
   * `authGeneration` (in-memory, restarts at 0 every process) — is what
   * still changes this string on a same-account reauth; see
   * `ChatGptAuth.signedInAccount()`.
   */
  continuationIdentity(binding: ModelBinding): string {
    if (!VIRTUAL_IDS.has(binding.providerId)) return `${binding.providerId}\0${binding.modelId}`;
    if (!this.chatgpt) throw new Error(CHATGPT_TURNED_OFF_MESSAGE);
    // Throws the sign-in-required sentence when signed out, or OpenAI's own
    // refusal when blocked — both are real states the caller (a dispatch, or
    // a restore) must see, not swallow.
    const live = this.chatgpt.signedInAccount();
    const accountFingerprint = createHash('sha256').update(live.accountId).digest('hex');
    return `${binding.providerId}\0${binding.modelId}\0${accountFingerprint}\0${live.credentialEpoch}`;
  }

  /** Re-check the saved OpenRouter key and store the answer (§3.4: launch,
   *  then every few minutes). Does nothing unless OpenRouter is turned on and
   *  has a key, so it never asks OpenRouter on behalf of someone not using it.
   *  Never throws. */
  async refreshOpenRouter(): Promise<void> {
    try {
      const p = this.readAll().find((x) => x.type === 'openrouter');
      if (!p?.enabled || !this.secrets.has(p.secretRef)) return;
      await this.testConnection(p.id);
    } catch { /* a background check has no one to tell; the next one retries */ }
  }

  /**
   * Connection test: the cheapest real call per type — a models-list fetch.
   * NEVER throws — always resolves { ok, message } so the Providers panel can
   * render the outcome without a try/catch on every call site.
   */
  async testConnection(id: string, candidateKey?: string): Promise<{ ok: boolean; message: string; verdict?: 'verified' | 'rejected' | 'unchecked' }> {
    // Everything — including the providers.json read and the localBaseUrl()
    // callback — lives inside the try, so no code path can throw past the
    // never-throws contract. (readAll rethrows non-ENOENT I/O errors, and
    // localBaseUrl is injected code we don't control.)
    let p: ProviderConfig | undefined;
    // The saved key this check used, so its verdict can be remembered (direct keys + custom endpoints).
    let usedKey: string | undefined;
    try {
      p = this.readAll().find((x) => x.id === id);
      // Kill switch (§6), the same guard languageModel() has: with chatgpt null
      // the virtual row is not in readAll(), so a Test on a leftover ChatGPT
      // card would read "not configured" — which sounds like the user forgot to
      // set something up. Say what actually happened, in the same words the
      // send path uses, so one state never gets two explanations.
      if (!p && VIRTUAL_IDS.has(id)) return { ok: false, message: CHATGPT_TURNED_OFF_MESSAGE };
      if (!p) return { ok: false, message: `Provider '${id}' is not configured.` };
      // Bare trailing slashes 404 on strict routers (`/v1//models`) —
      // createOpenAICompatible normalizes internally, but these hand-built
      // probe URLs don't get that treatment.
      const stripSlash = (u: string) => u.replace(/\/+$/, '');
      const needsKey = { ok: false, message: `${p.label} needs an API key — add one in Assistant settings → Cloud providers.` };
      const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
      let res: Response;
      switch (p.type) {
        case 'local-engine': {
          if (!this.localEngine?.installed()) {
            return { ok: false, message: 'The local engine is not installed yet.' };
          }
          // Boots the engine if needed — a connection test SHOULD prove the
          // whole path, and idle shutdown reaps it afterwards. A thrown
          // ensureRunning is caught by the outer try/catch → {ok:false,message}.
          const base = await this.localEngine.ensureRunning();
          // WHY the engine's own fetch (2026-10-30 audit F1): the engine now demands a password only its supervisor holds,
          // so a plain fetch here would be answered 401 and report a healthy engine as broken.
          res = await this.localEngine.fetchImpl()(`${stripSlash(base)}/models`, { signal });
          break;
        }
        case 'openrouter': {
          // Asks OpenRouter about the key itself (GET /key), which refuses a
          // bad key — the old probe hit the public /models list, which answers
          // any key and none, so Test could never fail (§1 D2).
          // `candidateKey`: the Connect dialog / first-run check a key BEFORE
          // saving it, so a typo never replaces a working key.
          let key = candidateKey?.trim();
          if (!key) {
            try {
              key = await this.keyFor(p);
            } catch (e: any) {
              // A saved key that can't be DECRYPTED is not a network problem —
              // say what actually happened, and leave the verdict alone.
              return { ok: false, message: e?.message ?? String(e) };
            }
          }
          if (!key) return needsKey;
          if (!this.health) return { ok: false, message: 'Checking OpenRouter keys is not available in this build.' };
          const saved = candidateKey === undefined && p.secretRef ? p.secretRef : undefined;
          const r = await this.health.check(p.baseUrl ?? OPENROUTER_BASE_URL, key, saved);
          return { ok: r.ok, message: r.message, verdict: r.verdict };
        }
        case 'openai-compatible': {
          if (!p.baseUrl) return { ok: false, message: `${p.label} has no endpoint URL configured.` };
          // A saved secretRef whose key can't be read back (deleted store,
          // keychain mismatch) means the user THINKS a key is set — say so
          // instead of probing with no credential and reporting a confusing 401.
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
        case 'anthropic': {
          const key = await this.keyFor(p);
          if (!key) return needsKey;
          usedKey = key;
          res = await fetch('https://api.anthropic.com/v1/models', {
            // Anthropic uses x-api-key (not a bearer header) and requires a
            // version header on every request.
            headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
            signal,
          });
          break;
        }
        case 'openai': {
          const key = await this.keyFor(p);
          if (!key) return needsKey;
          usedKey = key;
          res = await fetch('https://api.openai.com/v1/models', {
            headers: { Authorization: `Bearer ${key}` },
            signal,
          });
          break;
        }
        case 'google': {
          const key = await this.keyFor(p);
          if (!key) return needsKey;
          usedKey = key;
          // Google's API takes the key as a query param, not a header.
          res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`,
            { signal }
          );
          break;
        }
        case 'chatgpt': {
          // No network on purpose (§2): a probe would spend the user's plan,
          // and the account file already knows the answer. `ok` is exactly
          // isSignedIn(); the message says which state the card is in.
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
      // Remember the answer for a saved key (ux-review-1#U1): a refused key must still read refused
      // after Settings is reopened. A server error says nothing about the key, so it is not stored.
      const remember = (verdict: 'verified' | 'rejected') => {
        if (usedKey && p?.secretRef) this.health?.recordCheck(p.secretRef, usedKey, verdict);
        return verdict;
      };
      if (res.ok) return { ok: true, message: 'Connected.', ...(usedKey ? { verdict: remember('verified') } : {}) };
      if (res.status === 401 || res.status === 403) {
        return { ok: false, message: 'The API key was rejected — check it and try again.', ...(usedKey ? { verdict: remember('rejected') } : {}) };
      }
      return { ok: false, message: `The provider responded with HTTP ${res.status}.` };
    } catch (e: any) {
      // Network failure / timeout / DNS / store I/O — return, never throw
      // (UI contract). p may be unset if the read itself threw. Only a check that got as far as
      // sending a saved key counts as "unchecked"; recordCheck never lets it overwrite a real answer.
      if (usedKey && p?.secretRef) this.health?.recordCheck(p.secretRef, usedKey, 'unchecked');
      return { ok: false, message: `Could not reach ${p?.label ?? id}: ${e?.message ?? String(e)}`,
        ...(usedKey ? { verdict: 'unchecked' as const } : {}) };
    }
  }
}
