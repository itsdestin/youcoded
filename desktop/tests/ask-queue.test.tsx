// @vitest-environment jsdom
// Waiting requests are answered one at a time: which is on show, the count, and the guard that stops a press meant for
// one card from answering the next.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { advance, askKey, EMPTY_QUEUE, SWAP_GUARD_MS, useAskQueue, type QueuedAsk } from '../src/renderer/state/ask-queue';
import { AskQueueProvider } from '../src/renderer/components/ask-card/queue-context';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';

const ask = (key: string, extra: Partial<QueuedAsk> = {}): QueuedAsk => ({ key, ...extra });
const run = (...rounds: QueuedAsk[][]) => rounds.reduce(advance, EMPTY_QUEUE);

describe('which request is on show', () => {
  it('goes in the order they arrived, and a new one never replaces the one being read', () => {
    expect(run([ask('a')], [ask('b'), ask('a')]).shown).toBe('a');
    expect(run([ask('a')], [ask('b'), ask('a')], [ask('b')]).shown).toBe('b');
    expect(run([ask('a')], [ask('a'), ask('pw', { urgent: true })]).shown).toBe('a');
  });
  it('a password goes next, and a card that lost its buttons goes last', () => {
    const waiting = [ask('a'), ask('lost', { lost: true }), ask('b'), ask('pw', { urgent: true })];
    expect(run(waiting, waiting.slice(1)).shown).toBe('pw');
    expect(run(waiting, waiting.slice(1, 3)).shown).toBe('b');
    expect(run(waiting, waiting.slice(1, 2)).shown).toBe('lost');
    expect(run([ask('a'), ask('b')], [ask('a', { lost: true }), ask('b')]).shown).toBe('b');
  });
  it('the same id asked twice is one request, and different ids are never merged', () => {
    expect(run([ask('t1'), ask('browser:t1'), ask('media:t1'), ask('t1')]).order).toEqual(['t1', 'browser:t1', 'media:t1']);
  });
  it('two helpers whose models number steps alike are two requests', () => {
    const wren = askKey({ toolUseId: 'call_0', specialist: { childId: 'c1' } });
    expect(wren).not.toBe(askKey({ toolUseId: 'call_0', specialist: { childId: 'c2' } }));
    expect(wren).not.toBe(askKey({ toolUseId: 'call_0' }));
  });
  it('two requests under one key settle, so the chat never redraws forever', () => {
    const twins = [ask('call_0', { request: 'a' }), ask('call_0', { request: 'b' })];
    const once = run(twins);
    expect(advance(once, twins)).toBe(once);
    const { result, rerender } = renderHook(({ asks }) => useAskQueue(asks), { initialProps: { asks: twins } });
    rerender({ asks: twins.slice(1) });
    expect(result.current.shown).toBe('call_0');
  });
  it('nothing new keeps the same object, and an empty queue starts the count again', () => {
    const one = run([ask('a')]);
    expect(advance(one, [ask('a')])).toBe(one);
    expect(advance(one, [])).toBe(EMPTY_QUEUE);
  });
});

describe('a request whose step is renamed (the transcript line lands after the request)', () => {
  it('stays the same request: still on show, and not counted twice', () => {
    const early = [ask('stand-in', { request: 'r1' })];
    const after = run(early, [ask('toolu_1', { request: 'r1' })]);
    expect(after).toMatchObject({ order: ['toolu_1'], shown: 'toolu_1', answered: 0 });
    expect(run(early, [ask('toolu_1', { request: 'r1' })], [ask('toolu_2', { request: 'r2' })])).toMatchObject({ shown: 'toolu_2', answered: 1 });
  });
  it('shows no count and holds no press back', () => {
    const { result, rerender } = renderHook(({ asks }) => useAskQueue(asks), { initialProps: { asks: [ask('stand-in', { request: 'r1' })] } });
    rerender({ asks: [ask('toolu_1', { request: 'r1' })] });
    expect(result.current).toEqual({ shown: 'toolu_1', place: { count: undefined, readyAt: 0 } });
  });
});

describe('the count and the guard', () => {
  let now = 1000;
  beforeEach(() => { now = 1000; vi.spyOn(performance, 'now').mockImplementation(() => now); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('counts answered ones, says nothing for a single request, and guards only a swap', () => {
    const { result, rerender } = renderHook(({ asks }) => useAskQueue(asks), { initialProps: { asks: [ask('a')] } });
    expect(result.current.place).toEqual({ readyAt: 0 });
    rerender({ asks: [ask('a'), ask('b'), ask('c')] });
    expect(result.current.place).toMatchObject({ count: '1 of 3', readyAt: 0 });
    now = 5000;
    rerender({ asks: [ask('b'), ask('c')] });
    expect(result.current.shown).toBe('b');
    expect(result.current.place).toEqual({ count: '2 of 3', readyAt: 5000 + SWAP_GUARD_MS });
    expect(SWAP_GUARD_MS).toBe(400);
  });

  it('guards a request that arrives just after the last one was answered', () => {
    const { result, rerender } = renderHook(({ asks }) => useAskQueue(asks), { initialProps: { asks: [ask('a')] } });
    now = 5000;
    rerender({ asks: [] });
    expect(result.current).toEqual({ shown: null, place: { count: undefined, readyAt: 5000 + SWAP_GUARD_MS } });
    now = 5100;
    rerender({ asks: [ask('b')] });
    expect(result.current.shown).toBe('b');
    expect(result.current.place.readyAt).toBeGreaterThan(now);
  });

  it('a press inside the guard answers nothing; one after it does', async () => {
    const respond = vi.fn().mockResolvedValue(true);
    (window as any).claude = { session: { respondToPermission: respond }, remote: { broadcastAction: vi.fn() } };
    const tool = { toolUseId: 't', toolName: 'Bash', input: { command: 'ls' }, status: 'awaiting-approval', requestId: 'native-1' } as unknown as ToolCallState;
    render(<ChatProvider><AskQueueProvider value={{ readyAt: 1400 }}><ToolCard tool={tool} sessionId="s" /></AskQueueProvider></ChatProvider>);
    now = 1399;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes' })); fireEvent.keyDown(window, { key: 'Enter' }); });
    expect(respond).not.toHaveBeenCalled();
    now = 1400;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yes' })); });
    expect(respond).toHaveBeenCalledTimes(1);
  });
});
