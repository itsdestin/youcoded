import type { SessionInfo } from '../../../../shared/types';
import { FIXTURE_BASE, at } from './clock';

// One Claude Code and one native session. `provider` + `harnessId` mark native; the transcript does
// not. The other native ones show each brand's model chip.
// 
// A factory, so one store's mutations cannot leak into the next.
function anthropicErrorReview(): boolean {
  return typeof location !== 'undefined' && new URLSearchParams(location.search).get('anthropicError') === '1';
}

export function sessions(): SessionInfo[] {
  return [
    {
      id: 'wb-1',
      // The page's-assistant mockup (pages-finish step 3) plays a Money conversation here; its name should match it.
      name: typeof location !== 'undefined' && new URLSearchParams(location.search).get('seed') === 'bubbles-page-money-cc' ? 'October spending' : 'fix chat scroll stick',
      cwd: '/home/destin/youcoded-dev/youcoded',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'active',
      createdAt: FIXTURE_BASE,
      provider: 'claude',
      model: 'claude-sonnet-4-6',
    },
    {
      id: 'wb-2',
      name: 'theme contrast pass',
      cwd: '/home/destin/youcoded-dev/wecoded-themes',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'idle',
      createdAt: at(-10000000),
      provider: 'native',
      harnessId: 'coder',
      model: 'qwen2.5-coder:14b',
      // `?anthropicError=1`: the same session on the user's own Anthropic key, for the error cards.
      ...(anthropicErrorReview() ? { model: 'claude-opus-5-5', providerType: 'anthropic' } : {}),
      // `?agyChat=…`: the same chat as an Antigravity one.
      ...(typeof location !== 'undefined' && new URLSearchParams(location.search).has('agyChat') ? { provider: 'antigravity' as const, harnessId: undefined, model: undefined } : {}),
    },
    // Brand-colour showcase sessions (native)
    {
      id: 'wb-3',
      name: 'gpt-5.6 debug session',
      cwd: '/home/destin/youcoded-dev/wecoded-marketplace',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'idle',
      createdAt: at(-15000000),
      provider: 'native',
      harnessId: 'coder',
      // Bound to the ChatGPT plan's catalog, for its status bar, usage card and plan-limit card.
      model: 'gpt-5.6-sol',
    },
    {
      id: 'wb-4',
      name: 'gemini flash test',
      cwd: '/home/destin/youcoded-dev/youcoded',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'idle',
      createdAt: at(-20000000),
      lastMessageAt: Date.now() + (-10 * 60_000), // idle pill: 'Idle · …'
      provider: 'native',
      harnessId: 'coder',
      model: 'google/gemini-2.5-flash',
    },
    {
      id: 'wb-5',
      name: 'claude via openrouter',
      cwd: '/home/destin/youcoded-dev/youcoded',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'idle',
      createdAt: at(-25000000),
      lastMessageAt: Date.now() + (-3 * 3_600_000), // idle pill: 'Idle · …'
      provider: 'native',
      harnessId: 'coder',
      model: 'anthropic/claude-sonnet-4-6',
    },
    {
      id: 'wb-6',
      name: 'grok-3 reasoning test',
      cwd: '/home/destin/youcoded-dev/youcoded',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'idle',
      createdAt: at(-30000000),
      lastMessageAt: Date.now() + (-2 * 86_400_000), // idle pill: 'Idle · …'
      provider: 'native',
      harnessId: 'coder',
      model: 'x-ai/grok-3',
    },
    {
      id: 'wb-7',
      name: 'kimi-k1.5 moonshot session',
      cwd: '/home/destin/youcoded-dev/youcoded',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'idle',
      createdAt: at(-35000000),
      lastMessageAt: Date.now() + (-45 * 86_400_000), // idle pill: 'Idle · …'
      provider: 'native',
      harnessId: 'coder',
      model: 'moonshot/kimi-k1.5',
    },
    {
      id: 'wb-8',
      name: 'deepseek r1 reasoning',
      cwd: '/home/destin/youcoded-dev/youcoded',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'idle',
      createdAt: at(-40000000),
      provider: 'native',
      harnessId: 'coder',
      model: 'deepseek/deepseek-r1',
    },
    {
      id: 'wb-9',
      name: 'llama-3.3 70b local',
      cwd: '/home/destin/youcoded-dev/youcoded',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'idle',
      createdAt: at(-45000000),
      provider: 'native',
      harnessId: 'coder',
      model: 'meta-llama/llama-3.3-70b-instruct',
    },
    {
      id: 'wb-10',
      name: 'codestral fast edit',
      cwd: '/home/destin/youcoded-dev/youcoded',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'idle',
      createdAt: at(-50000000),
      provider: 'native',
      harnessId: 'coder',
      model: 'mistralai/codestral-2501',
    },
    // A native conversation that hired helpers (conversations/specialists.jsonl).
    {
      id: 'wb-11',
      name: 'specialists demo',
      cwd: '/home/destin/youcoded-dev/wecoded-themes',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'active',
      createdAt: at(-5000000),
      provider: 'native',
      harnessId: 'coder',
      model: 'qwen3.6-35b-a3b'
    },
  ];
}

// Landing-page embed (scenario=site): ONE native session, so a visitor sees a conversation, not tabs.
export function siteSessions(): SessionInfo[] {
  return [
    {
      id: 'site-1',
      name: 'plan my week',
      cwd: '/home/you/Documents',
      permissionMode: 'normal',
      skipPermissions: false,
      status: 'idle',
      createdAt: at(-10000000),
      provider: 'native',
      harnessId: 'coder',
      model: 'qwen3-coder-30b-a3b-instruct',
      // WHY: the mesh "chat moved here and cannot run" screens (`?stuck=`) are about Claude, so their idle chat is a Claude one
      ...(typeof location !== 'undefined' && new URLSearchParams(location.search).get('stuck') ? { provider: 'claude' as const, harnessId: undefined, model: 'claude-sonnet-4-6' } : {}),
    },
  ];
}

// Promo (student=1): the site session plus four. site-1 stays FIRST: only it has a conversation
// (seed-chat.ts), the app opens on it, and it is the pill the promo drags.
export function studentSessions(): SessionInfo[] {
  const [planMyWeek] = siteSessions();
  const student = (id: string, name: string, cwd: string, createdAt: number, model: string): SessionInfo => ({
    id, name, cwd, createdAt, model,
    permissionMode: 'normal', skipPermissions: false, status: 'idle',
    provider: 'native', harnessId: 'coder',
  });
  return [
    planMyWeek,
    student('site-2', 'econ study guide', '/home/you/School/Econ 201', at(-11000000), 'qwen3-coder-30b-a3b-instruct'),
    student('site-3', 'club newsletter', '/home/you/Robotics Club', at(-12000000), 'anthropic/claude-sonnet-4-6'),
    student('site-4', 'compare two laptops', '/home/you/Documents', at(-13000000), 'qwen3-coder-30b-a3b-instruct'),
    student('site-5', 'cover letter', '/home/you/Job hunt', at(-14000000), 'openai/gpt-5.6-sol'),
  ];
}
