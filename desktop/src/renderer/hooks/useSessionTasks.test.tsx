// @vitest-environment jsdom
// Node 22+ has a stub globalThis.localStorage with no real methods, which shadows jsdom's, so stub the
// global with an in-memory one.
import React from 'react';
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { ChatProvider, useChatDispatch } from '../state/chat-context';
import { useSessionTasks, INACTIVE_STORAGE_KEY } from './useSessionTasks';

const SESSION_ID = 'sess-test';

// ── localStorage stub for Node 25 ──────────────────────────────────────────
// Replace Node's non-functional globalThis.localStorage with a plain
// in-memory Map-backed storage so all bare `localStorage` accesses work.
function makeLocalStorageMock() {
  let store: Record<string, string> = {};
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => { store[key] = String(value); },
    removeItem: (key: string) => { delete store[key]; },
    clear: () => { store = {}; },
    get length() { return Object.keys(store).length; },
    key: (n: number) => Object.keys(store)[n] ?? null,
  };
}

const lsMock = makeLocalStorageMock();
beforeAll(() => { vi.stubGlobal('localStorage', lsMock); });
afterAll(() => { vi.unstubAllGlobals(); });

function Providers({ children }: { children: React.ReactNode }) {
  return <ChatProvider>{children}</ChatProvider>;
}

interface SeedCall {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  response?: string;
  isError?: boolean;
}

// SESSION_INIT must come first: the reducer ignores TRANSCRIPT_TOOL_USE for unknown sessions.
function useSeedTasks() {
  const dispatch = useChatDispatch();
  return (calls: SeedCall[]) => {
    // Ensure the session exists — the reducer ignores TRANSCRIPT_TOOL_USE
    // for unknown session IDs.
    dispatch({ type: 'SESSION_INIT', sessionId: SESSION_ID });
    for (const call of calls) {
      dispatch({
        type: 'TRANSCRIPT_TOOL_USE',
        sessionId: SESSION_ID,
        toolUseId: call.toolUseId,
        toolName: call.toolName,
        toolInput: call.input,
      } as any);
      if (call.response !== undefined) {
        dispatch({
          type: 'TRANSCRIPT_TOOL_RESULT',
          sessionId: SESSION_ID,
          toolUseId: call.toolUseId,
          result: call.response,
          isError: call.isError ?? false,
        } as any);
      }
    }
  };
}

describe('useSessionTasks', () => {
  beforeEach(() => {
    localStorage.removeItem(INACTIVE_STORAGE_KEY);
  });

  it('returns empty state for a session with no task tool calls', () => {
    const { result } = renderHook(() => useSessionTasks(SESSION_ID), { wrapper: Providers });
    expect(result.current.tasks).toEqual([]);
    expect(result.current.counts).toEqual({ running: 0, pending: 0, completed: 0, inactive: 0 });
  });

  it('derives tasks live as TaskCreate/TaskUpdate events arrive', () => {
    const { result } = renderHook(() => {
      const seed = useSeedTasks();
      const tasks = useSessionTasks(SESSION_ID);
      return { seed, ...tasks };
    }, { wrapper: Providers });

    act(() => {
      result.current.seed([
        {
          toolUseId: 't1', toolName: 'TaskCreate',
          input: { subject: 'First', description: 'desc' },
          response: 'Task #1 created successfully: First',
        },
        {
          toolUseId: 't2', toolName: 'TaskUpdate',
          input: { taskId: '1', status: 'in_progress' },
        },
      ]);
    });

    expect(result.current.tasks).toHaveLength(1);
    expect(result.current.tasks[0].id).toBe('1');
    expect(result.current.tasks[0].status).toBe('in_progress');
    expect(result.current.counts.running).toBe(1);
  });

  it('marks a task inactive and persists it to localStorage', () => {
    const { result } = renderHook(() => {
      const seed = useSeedTasks();
      return { seed, ...useSessionTasks(SESSION_ID) };
    }, { wrapper: Providers });

    act(() => {
      result.current.seed([{
        toolUseId: 't1', toolName: 'TaskCreate',
        input: { subject: 'X' }, response: 'Task #1 created successfully: X',
      }]);
    });
    act(() => { result.current.markInactive('1'); });

    expect(result.current.tasks[0].markedInactive).toBe(true);
    expect(result.current.counts.inactive).toBe(1);
    const stored = JSON.parse(localStorage.getItem(INACTIVE_STORAGE_KEY)!);
    expect(stored[SESSION_ID]).toContain('1');
  });

  it('unhides a task and updates localStorage', () => {
    localStorage.setItem(INACTIVE_STORAGE_KEY, JSON.stringify({ [SESSION_ID]: ['1'] }));

    const { result } = renderHook(() => {
      const seed = useSeedTasks();
      return { seed, ...useSessionTasks(SESSION_ID) };
    }, { wrapper: Providers });

    act(() => {
      result.current.seed([{
        toolUseId: 't1', toolName: 'TaskCreate',
        input: { subject: 'X' }, response: 'Task #1 created successfully: X',
      }]);
    });
    expect(result.current.tasks[0].markedInactive).toBe(true);

    act(() => { result.current.unhide('1'); });
    expect(result.current.tasks[0].markedInactive).toBeFalsy();
    const stored = JSON.parse(localStorage.getItem(INACTIVE_STORAGE_KEY) ?? '{}');
    expect(stored[SESSION_ID] ?? []).not.toContain('1');
  });

  it('clears markedInactive automatically when the task transitions to completed', () => {
    localStorage.setItem(INACTIVE_STORAGE_KEY, JSON.stringify({ [SESSION_ID]: ['1'] }));

    const { result } = renderHook(() => {
      const seed = useSeedTasks();
      return { seed, ...useSessionTasks(SESSION_ID) };
    }, { wrapper: Providers });

    act(() => {
      result.current.seed([
        {
          toolUseId: 't1', toolName: 'TaskCreate',
          input: { subject: 'X' }, response: 'Task #1 created successfully: X',
        },
        {
          toolUseId: 't2', toolName: 'TaskUpdate',
          input: { taskId: '1', status: 'completed' },
        },
      ]);
    });

    // The auto-clear effect fires inside `act`, so by now the flag is cleared.
    expect(result.current.tasks[0].markedInactive).toBeFalsy();
    const stored = JSON.parse(localStorage.getItem(INACTIVE_STORAGE_KEY) ?? '{}');
    expect(stored[SESSION_ID] ?? []).not.toContain('1');
  });

  // A native session plans with TodoWrite, its only task tool; it arrives as an ordinary
  // TRANSCRIPT_TOOL_USE and the chip's counts must follow.
  it('counts a native session\'s TodoWrite list, and the next write replaces it', () => {
    const { result } = renderHook(() => {
      const seed = useSeedTasks();
      return { seed, ...useSessionTasks(SESSION_ID) };
    }, { wrapper: Providers });

    act(() => {
      result.current.seed([{
        toolUseId: 'n1', toolName: 'TodoWrite',
        input: { todos: [
          { content: 'Read the file', status: 'in_progress', activeForm: 'Reading the file' },
          { content: 'Fix it', status: 'pending', activeForm: 'Fixing it' },
        ] },
        response: 'Todo list updated: 2 items, 0 completed.',
      }]);
    });
    expect(result.current.counts).toEqual({ running: 1, pending: 1, completed: 0, inactive: 0 });

    act(() => {
      result.current.seed([{
        toolUseId: 'n2', toolName: 'TodoWrite',
        input: { todos: [
          { content: 'Read the file', status: 'completed', activeForm: 'Reading the file' },
          { content: 'Fix it', status: 'in_progress', activeForm: 'Fixing it' },
        ] },
        response: 'Todo list updated: 2 items, 1 completed.',
      }]);
    });
    expect(result.current.counts).toEqual({ running: 1, pending: 0, completed: 1, inactive: 0 });

    // A write the tool rejected changes nothing (the harness never replaced its list).
    act(() => {
      result.current.seed([{
        toolUseId: 'n3', toolName: 'TodoWrite',
        input: { todos: [{ content: 'Fix it', status: 'completed', activeForm: 'Fixing it' }] },
        response: 'Invalid input', isError: true,
      }]);
    });
    expect(result.current.counts).toEqual({ running: 1, pending: 0, completed: 1, inactive: 0 });
  });
});

// /clear ends the to-do list's context: earlier cards stay (faded) but Open tasks stops counting them.
describe('useSessionTasks after /clear', () => {
  beforeEach(() => { localStorage.removeItem(INACTIVE_STORAGE_KEY); });
  const todos = (id: string, items: Array<[string, string]>) => ({
    toolUseId: id, toolName: 'TodoWrite',
    input: { todos: items.map(([content, status]) => ({ content, status, activeForm: content })) },
    response: 'Todo list updated',
  });

  it('drops the list written before the clear, and shows the one written after it', () => {
    const { result } = renderHook(() => {
      const seed = useSeedTasks();
      const dispatch = useChatDispatch();
      return { seed, dispatch, ...useSessionTasks(SESSION_ID) };
    }, { wrapper: Providers });

    act(() => { result.current.seed([todos('w1', [['Write the intro', 'pending'], ['Fix the chart', 'pending'], ['Send it', 'pending']])]); });
    expect(result.current.counts.pending).toBe(3);

    act(() => { result.current.dispatch({ type: 'CLEAR_TIMELINE', sessionId: SESSION_ID, markerId: 'clear-1', timestamp: 1 } as any); });
    expect(result.current.tasks).toEqual([]);
    expect(result.current.counts).toEqual({ running: 0, pending: 0, completed: 0, inactive: 0 });

    act(() => { result.current.seed([todos('w2', [['New plan', 'in_progress']])]); });
    expect(result.current.tasks.map((t) => t.subject)).toEqual(['New plan']);
  });

  it('a compact divider keeps the list (compaction keeps it in context)', () => {
    const { result } = renderHook(() => {
      const seed = useSeedTasks();
      const dispatch = useChatDispatch();
      return { seed, dispatch, ...useSessionTasks(SESSION_ID) };
    }, { wrapper: Providers });
    act(() => { result.current.seed([todos('w1', [['Keep me', 'pending']])]); });
    act(() => { result.current.dispatch({ type: 'COMPACTION_COMPLETE', sessionId: SESSION_ID, markerId: 'compact-1', timestamp: 1, auto: true } as any); });
    expect(result.current.tasks.map((t) => t.subject)).toEqual(['Keep me']);
  });
});

// A "marked inactive" flag on an item that left the list is dropped.
describe('useSessionTasks inactive flags for to-do items', () => {
  beforeEach(() => { localStorage.removeItem(INACTIVE_STORAGE_KEY); });
  it('forgets the flag of an item a newer list no longer has, keeps the others', () => {
    const { result } = renderHook(() => ({ seed: useSeedTasks(), ...useSessionTasks(SESSION_ID) }), { wrapper: Providers });
    const write = (id: string, items: string[]) => ({ toolUseId: id, toolName: 'TodoWrite',
      input: { todos: items.map((content) => ({ content, status: 'pending', activeForm: content })) }, response: 'ok' });
    act(() => { result.current.seed([write('w1', ['Old wording', 'Stays'])]); });
    act(() => { result.current.markInactive('todo:Old wording'); result.current.markInactive('todo:Stays'); });
    act(() => { result.current.seed([write('w2', ['New wording', 'Stays'])]); });
    const stored = JSON.parse(localStorage.getItem(INACTIVE_STORAGE_KEY) ?? '{}');
    expect(stored[SESSION_ID]).toEqual(['todo:Stays']);
  });
});

describe('useSessionTasks and tool steps that are not tasks', () => {
  it('does not redraw its reader for them, and does for a task call', () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders++;
      const seed = useSeedTasks();
      return { seed, ...useSessionTasks(SESSION_ID) };
    }, { wrapper: Providers });
    act(() => result.current.seed([{ toolUseId: 't1', toolName: 'TaskCreate', input: { subject: 'One' }, response: 'Task #1 created successfully: One' }]));
    expect(result.current.tasks.map((t) => t.subject)).toEqual(['One']);
    const before = renders;
    act(() => result.current.seed([{ toolUseId: 'b1', toolName: 'Bash', input: { command: 'ls' }, response: 'a' }]));
    act(() => result.current.seed([{ toolUseId: 'b2', toolName: 'Read', input: { file_path: 'a' }, response: 'a' }]));
    expect(renders).toBe(before);
    act(() => result.current.seed([{ toolUseId: 't2', toolName: 'TaskUpdate', input: { taskId: '1', status: 'completed' }, response: 'ok' }]));
    expect(result.current.tasks.map((t) => t.status)).toEqual(['completed']);
  });
});
