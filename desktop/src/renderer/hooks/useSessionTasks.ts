import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSessionPreClearToolIds, useSessionTaskCalls } from '../state/chat-context';
import { buildTasksByIdShared, TaskState } from '../state/task-state';

export const INACTIVE_STORAGE_KEY = 'youcoded-tasks-inactive-v1';

type InactiveMap = Record<string, string[]>;

interface Counts {
  running: number;
  pending: number;
  completed: number;
  inactive: number;
}

function readInactive(): InactiveMap {
  try {
    const raw = localStorage.getItem(INACTIVE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writeInactive(map: InactiveMap): void {
  try {
    localStorage.setItem(INACTIVE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage full or unavailable: the flag is a nice-to-have.
  }
}

/**
* A session's tasks, derived from toolCalls, with a localStorage "marked inactive" overlay for
* stale open tasks. The flag clears when a task completes.
*/
export function useSessionTasks(sessionId: string) {
  // A selector, not useChatState: the one instance lives in AppInner, which must not re-render
  // per streamed word or per tool step.
  const toolCalls = useSessionTaskCalls(sessionId);
  // Tool calls before the last /clear are gone.
  const beforeClear = useSessionPreClearToolIds(sessionId);
  const [inactiveMap, setInactiveMap] = useState<InactiveMap>(() => readInactive());

  const sessionInactive = useMemo(
    () => new Set(inactiveMap[sessionId] ?? []),
    [inactiveMap, sessionId],
  );

  const derived = useMemo(() => buildTasksByIdShared(toolCalls, beforeClear), [toolCalls, beforeClear]);

  const tasks = useMemo<TaskState[]>(() => {
    const out: TaskState[] = [];
    for (const t of derived.values()) {
      out.push({ ...t, markedInactive: sessionInactive.has(t.id) });
    }
    out.sort((a, b) => a.orderIndex - b.orderIndex);
    return out;
  }, [derived, sessionInactive]);

  // Clear the inactive flag once a task completes.
  useEffect(() => {
    const toClear = tasks
      .filter(t => t.markedInactive && t.status === 'completed')
      .map(t => t.id);
    // Also drop flags for to-do items that left the list (their ids come from their words). Only
    // while a list is showing, so flags survive a resume still loading.
    const liveTodo = tasks.filter(t => t.id.startsWith('todo:'));
    if (liveTodo.length > 0) {
      const live = new Set(liveTodo.map(t => t.id));
      for (const id of sessionInactive) if (id.startsWith('todo:') && !live.has(id)) toClear.push(id);
    }
    if (toClear.length === 0) return;
    setInactiveMap(prev => {
      const curr = new Set(prev[sessionId] ?? []);
      let changed = false;
      for (const id of toClear) { if (curr.delete(id)) changed = true; }
      if (!changed) return prev;
      const next = { ...prev };
      if (curr.size === 0) delete next[sessionId];
      else next[sessionId] = [...curr];
      writeInactive(next);
      return next;
    });
  }, [tasks, sessionId, sessionInactive]);

  const counts = useMemo<Counts>(() => {
    let running = 0, pending = 0, completed = 0, inactive = 0;
    for (const t of tasks) {
      if (t.markedInactive) { inactive++; continue; }
      if (t.status === 'in_progress') running++;
      else if (t.status === 'completed' || t.status === 'deleted') completed++;
      else pending++; // undefined status counts as pending (just created)
    }
    return { running, pending, completed, inactive };
  }, [tasks]);

  const markInactive = useCallback((taskId: string) => {
    setInactiveMap(prev => {
      const curr = new Set(prev[sessionId] ?? []);
      curr.add(taskId);
      const next = { ...prev, [sessionId]: [...curr] };
      writeInactive(next);
      return next;
    });
  }, [sessionId]);

  const unhide = useCallback((taskId: string) => {
    setInactiveMap(prev => {
      const curr = new Set(prev[sessionId] ?? []);
      curr.delete(taskId);
      const next = { ...prev };
      if (curr.size === 0) delete next[sessionId];
      else next[sessionId] = [...curr];
      writeInactive(next);
      return next;
    });
  }, [sessionId]);

  // The storage event fires only for OTHER tabs, so mount ONE instance per page (App.tsx) and
  // pass the result down.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === INACTIVE_STORAGE_KEY) setInactiveMap(readInactive());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  return { tasks, counts, markInactive, unhide };
}
