// @vitest-environment jsdom
// A Resume row of a chat on another device draws the dot its tab would.
import { render, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatDot } from '../src/renderer/components/mesh/ChatDot';
import type { MeshChatFact } from '../src/shared/mesh-devices-types';

afterEach(cleanup);
const dot = (o: Record<string, unknown>) => render(<ChatDot fact={{ isThisDevice: false, ...o } as unknown as MeshChatFact} />).container.querySelector('[data-status]')?.getAttribute('data-status') ?? null;

describe('the dot on another device\'s chat', () => {
  it.each([
    [{ waits: 'error', unread: { kind: 'reply', at: 1 } }, 'red'],
    [{ unread: { kind: 'failure', at: 1 } }, 'amber'],
    [{ unread: { kind: 'reply', at: 1 } }, 'blue'],
    [{}, null],
    [{ isThisDevice: true, waits: 'needs-you' }, null],
  ])('%j -> %s', (o, color) => { expect(dot(o)).toBe(color); });
});
