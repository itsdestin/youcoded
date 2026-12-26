// What a page may learn from the Inbox: nothing without the person's yes (checked in main), and never a command,
// a file name, a failure's words or an ask's payload.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { PageConnectionsStore } from '../src/main/pages/connections-store';
import { initPagesService } from '../src/main/pages/pages-service';
import { parseConnections } from '../src/main/pages/page-connections';
import { inboxForPage } from '../src/main/inbox/page-view';
import { buildInbox, type ListInput, type ListSession } from '../src/main/inbox/inbox-list';
import type { InboxStop } from '../src/shared/inbox-types';

const ask = (id: string, tool_name: string, tool_input: unknown, expired = false) =>
  ({ expired, event: { type: 'PermissionRequest', payload: { _requestId: id, tool_name, tool_input } } });
const summary = (o: Record<string, unknown> = {}) => ({ awaitingCount: 0, working: false, ready: false, attention: 'ok', ...o }) as never;
const chat = (id: string, o: Partial<ListSession> = {}): ListSession => ({
  id, conversationId: `c-${id}`, name: `Chat ${id}`, cwd: '/home/me/garden', provider: 'claude', summary: summary(), asks: [], waits: [], ...o,
});
const input = (o: Partial<ListInput>): ListInput => ({ sessions: [], saved: [], snoozes: {}, seen: new Map(), closed: {}, now: 1_000_000, ...o });
const stop: InboxStop = { id: 'stop:s5:1', sessionId: 's5', conversationId: 'c-s5', name: 'Chat s5', cwd: '/home/me/garden', provider: 'native', reason: 'error', at: 1, action: 'retry', detail: 'cannot read /home/me/secret-notes.txt' };

describe('the Inbox as a page sees it', () => {
  const items = buildInbox(input({
    sessions: [
      chat('s1', { asks: [ask('q1', 'AskUserQuestion', { questions: [{ question: 'Which colour?', options: [{ label: 'Teal-answer' }] }] })] }),
      chat('s2', { asks: [ask('p1', 'Bash', { command: 'rm -r ~/Pictures/Duplicates' })] }),
      chat('s3', { asks: [ask('p2', 'Edit', { file_path: '/home/me/budget-2026.csv', old_string: 'a', new_string: 'b' })] }),
      chat('s4', { asks: [ask('p3', 'Bash', { command: 'curl https://example.com/x' }, true)] }),
      chat('s5'),
      chat('s6', { asks: [ask('pl', 'ExitPlanMode', { plan: 'edit deploy.sh' })] }),
      chat('s7', { waits: [{ id: 'prompt:s7:1', text: 'Trust /home/me/garden/run.sh?' }] }),
      chat('s8', { summary: summary({ ready: true, note: 'Wrote report.pdf' }) }),
      chat('s9', { summary: summary({ working: true }), runningTool: 'Bash' }),
    ],
    saved: [{ id: 'old', conversationId: 'c-old', sessionId: null, name: 'Old', cwd: '/home/me/budget', provider: 'claude', kind: 'permission', title: 'Wants to run: rm old-report.csv', since: 5, payload: { tool_name: 'Bash' } }],
    stops: [stop],
  })).items;
  const seen = inboxForPage(items, (cwd) => cwd.split('/').pop()!);

  it('gives only title, kind, job, project and waiting since', () => {
    expect(seen.length).toBeGreaterThan(0);
    for (const i of seen) expect(Object.keys(i).sort()).toEqual(['job', 'kind', 'project', 'title', 'waitingSince']);
  });

  it('never carries a command, a file name, a failure\'s words, an answer or a payload', () => {
    const text = JSON.stringify(seen);
    for (const secret of ['rm ', 'Duplicates', 'budget-2026', 'curl', 'example.com', 'deploy.sh', 'run.sh', 'report.pdf', 'secret-notes', 'old-report', 'Teal-answer', 'q1', 'c-s1']) {
      expect(text).not.toContain(secret);
    }
  });

  it('keeps a question\'s own words and a fixed phrase for the rest, and leaves out working chats', () => {
    const titles = seen.map((i) => `${i.kind}: ${i.title}`);
    expect(titles).toContain('question: Which colour?');
    expect(titles).toContain('permission: Needs your permission');
    expect(titles).toContain('plan: Has a plan for you to approve');
    expect(titles).toContain('elsewhere: Needs you in the chat');
    expect(titles).toContain('stopped: Stopped');
    expect(titles).toContain('finished: Chat s8');
    expect(seen.map((i) => i.kind)).not.toContain('working');
  });

  it('leaves out snoozed things and hides anything shaped like a key in a question', () => {
    const list = buildInbox(input({
      sessions: [chat('s1', { asks: [ask('q1', 'AskUserQuestion', { questions: [{ question: 'Use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789?' }] })] }), chat('s2', { asks: [ask('p1', 'Bash', {})] })],
      snoozes: { p1: 2_000_000 },
    })).items;
    const out = inboxForPage(list, () => 'garden');
    expect(out).toHaveLength(1);
    expect(out[0].title).not.toContain('abcdefghijklmnop');
  });
});

describe('the inbox permission, checked in main', () => {
  let root: string;
  let service: ReturnType<typeof initPagesService>;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'pages-inbox-'));
    service = initPagesService({
      personalRoot: () => path.join(root, 'Personal'), listProjects: async () => [], deviceId: () => 'dev-1',
      localFallbackDir: () => path.join(root, 'local'),
      connections: new PageConnectionsStore(path.join(root, 'userData'), new SecretsStore(path.join(root, 'userData'), getSecretStorage())),
      broadcast: () => {},
    });
  });
  afterEach(() => { service.stop(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

  async function writePage(slug: string, connections: unknown[]) {
    const dir = path.join(root, 'Personal', 'Pages', slug);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'page.json'), JSON.stringify({ name: slug, description: 'd', icon: 'page', connections }));
    await fs.writeFile(path.join(dir, 'page.html'), '<!doctype html><html><body>hi</body></html>');
  }
  const LINE = { id: 'inbox', kind: 'inbox' };
  const items = [{ title: 'Which colour?', kind: 'question' as const, job: null, project: 'p', waitingSince: '2026-01-01T00:00:00.000Z' }];

  it('gives nothing to a page that has not been allowed, or does not ask, and does not even read', async () => {
    await writePage('board', [LINE]);
    await writePage('plain', []);
    const read = vi.fn(() => items);
    for (const id of ['personal:board', 'personal:plain', 'personal:missing']) {
      expect((await service.inbox(id, read)).ok).toBe(false);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('answers only the page that was allowed, and stops when the line is removed', async () => {
    await writePage('board', [LINE]);
    await writePage('other', [LINE]);
    await service.listAndWatch();
    expect((await service.approve('personal:board', {}, { remote: false })).ok).toBe(true);
    expect(await service.inbox('personal:board', () => items)).toEqual({ ok: true, items });
    expect((await service.inbox('personal:other', () => items)).ok).toBe(false);
    await service.removeConnection('personal:board', 'inbox');
    expect((await service.inbox('personal:board', () => items)).ok).toBe(false);
  });

  it('is one line per page and never beside the whole internet', () => {
    expect(parseConnections([LINE, { id: 'two', kind: 'inbox' }])).toHaveLength(1);
    expect(parseConnections([LINE, { id: 'net', kind: 'open' }]).map((c) => c.kind)).not.toEqual(['inbox', 'open']);
  });
});
