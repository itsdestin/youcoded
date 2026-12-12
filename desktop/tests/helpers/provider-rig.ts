// Shared setup for tests/ai-providers.test.ts: a real ProviderRegistry over a temp
// folder, a fake ChatGPT sign-in whose network call is recorded, and a stand-in
// local engine. Nothing here touches the network.
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { expect } from 'vitest';
import { NativeHome } from '../../src/main/native-home';
import { SecretsStore } from '../../src/main/providers/secrets-store';
import { getSecretStorage } from '../../src/main/providers/secret-storage';
import { ProviderRegistry } from '../../src/main/providers/provider-registry';
import type { OpenRouterHealth } from '../../src/main/providers/openrouter-health';
import type { ChatGptAuth } from '../../src/main/providers/chatgpt-auth';
import type { LocalEngineHook } from '../../src/main/engine/engine-manager';
import { HarnessSession } from '../../src/main/harness/harness-session';
import { makeOpts, scriptModel } from './harness-fakes';
import { browserToolsAsMcp } from '../../src/main/assistant-browser/browser-tool-specs';

export const SIGN_IN_REQUIRED = 'Sign in with ChatGPT in Assistant settings → Cloud providers to use this model.';

export interface Rig {
  root: string; secrets: SecretsStore; reg: ProviderRegistry;
  /** A second registry over the SAME folder with other collaborators. */
  make: (engine?: LocalEngineHook | null, chatgpt?: ChatGptAuth | null, health?: OpenRouterHealth | null) => ProviderRegistry;
  file: () => any;
  row: (id: string) => Promise<any>;
  cleanup: () => void;
}
export async function makeRig(): Promise<Rig> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-provreg-'));
  const secrets = new SecretsStore(root, getSecretStorage());
  const make = (engine: LocalEngineHook | null = null, chatgpt: ChatGptAuth | null = null, health: OpenRouterHealth | null = null) =>
    new ProviderRegistry(new NativeHome(root), secrets, engine, chatgpt, health);
  const reg = make();
  await reg.init();
  return {
    root, secrets, reg, make,
    file: () => JSON.parse(fs.readFileSync(path.join(root, '.youcoded', 'providers.json'), 'utf8')),
    row: async (id) => (await reg.list()).find((p) => p.id === id),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }),
  };
}

export function engineHook(overrides: Partial<LocalEngineHook> = {}): LocalEngineHook {
  return {
    installed: () => true,
    ensureRunning: async () => 'http://127.0.0.1:9999/v1',
    fetchImpl: () => fetch,
    ensureServable: async () => true,
    recordReply: () => {},
    ...overrides,
  };
}

interface FakeOpts { signedIn?: boolean; blockedReason?: string; token?: string; credentialEpoch?: string; route?: 'codex' | 'official'; reply?: () => Response | Promise<Response> }
export interface Captured { url: string; headers: Record<string, string>; body: any }

/** A Responses-API event stream (what the plan's endpoint answers). */
export function responsesStream(o: { text?: string; toolCall?: { name: string; args: string } }): string {
  const ev: any[] = [{ type: 'response.created', response: { id: 'resp_1', created_at: 1757000000, model: 'gpt-5.5' } }];
  if (o.text != null) {
    ev.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } });
    ev.push({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: o.text });
    ev.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: o.text }] } });
  }
  if (o.toolCall) {
    ev.push({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: o.toolCall.name, arguments: '', status: 'in_progress' } });
    ev.push({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: o.toolCall.name, arguments: o.toolCall.args, status: 'completed' } });
  }
  ev.push({ type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
  return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}
export function sse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** A ChatGptAuth stand-in with only the surface the registry uses; its fetch records
 *  the request and REPLACES the authorization header like the real one. */
export function fakeChatGpt(o: FakeOpts = {}): { auth: ChatGptAuth; requests: Captured[] } {
  const signedIn = o.signedIn ?? true;
  const requests: Captured[] = [];
  const auth = {
    route: o.route ?? 'codex',
    isSignedIn: () => signedIn && !o.blockedReason,
    status: () =>
      !signedIn ? { state: 'signed-out' }
      : o.blockedReason ? { state: 'blocked', email: 'd@example.com', reason: o.blockedReason }
      : { state: 'signed-in', email: 'd@example.com', plan: 'free', usage: null },
    signedInAccount: () => {
      if (!signedIn) throw new Error(SIGN_IN_REQUIRED);
      if (o.blockedReason) { const e = new Error(o.blockedReason); e.name = 'ChatGptBlockedError'; throw e; }
      return { accountId: 'acct_123', email: 'd@example.com', plan: 'free', authGeneration: 1, credentialEpoch: o.credentialEpoch ?? 'epoch-1' };
    },
    models: async () => [],
    fetch: () => async (input: any, init: any) => {
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${o.token ?? 'real-access-token'}`);
      requests.push({ url: String(input), headers: Object.fromEntries(headers.entries()), body: init?.body ? JSON.parse(init.body) : undefined });
      return o.reply ? await o.reply() : sse(responsesStream({ text: 'Hello there' }));
    },
  };
  return { auth: auth as unknown as ChatGptAuth, requests };
}

/** The browser tools exactly as the harness builds them for a request. */
export function browserToolsForRequest() {
  const session = new HarnessSession(makeOpts({
    toolServices: { browser: { callTool: async () => ({ text: 'unused' }) } } as any,
  }), async () => scriptModel([{ text: 'unused' }]) as any);
  return (session as any).buildAiTools();
}

/** Every browser tool reaches the wire with its exact description and schema. */
export function expectBrowserWireSchemas(wireTools: any[]) {
  for (const expected of browserToolsAsMcp()) {
    const wire = wireTools.find((t: any) => t.name === expected.name);
    expect(wire, expected.name).toBeDefined();
    expect(wire.description).toBe(expected.description);
    const { $schema: _dialect, ...parameters } = wire.parameters;
    expect(parameters).toEqual(expected.inputSchema);
  }
  const navigate = wireTools.find((t: any) => t.name === 'BrowserNavigate');
  expect(navigate.parameters.required).toEqual(['url']);
  expect(Object.keys(navigate.parameters.properties).sort()).toEqual(['newTab', 'url']);
  expect(wireTools.find((t: any) => t.name === 'BrowserHistory').parameters.required).toEqual(['direction']);
  expect(wireTools.find((t: any) => t.name === 'BrowserZoom').parameters.required).toEqual(['zoom']);
}
