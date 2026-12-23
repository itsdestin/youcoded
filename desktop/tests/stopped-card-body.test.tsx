// @vitest-environment jsdom
// An opened stopped card: no "Failed" mark, and what the command had already printed stays readable.
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import ToolBody from '../src/renderer/components/tool-views/ToolBody';
import type { ToolCallState } from '../src/shared/types';

afterEach(cleanup);

const bash = (error: string): ToolCallState => ({ toolUseId: 't', toolName: 'Bash', input: { command: 'make' }, status: 'failed', error } as ToolCallState);

describe('an opened stopped or refused command', () => {
  it('is not marked Failed and keeps the output printed before the Stop', () => {
    const { container } = render(<ToolBody tool={bash('Canceled: the user interrupted this operation.\nbuilt part one\n[cwd: /w · exit ?]')} />);
    expect(container.textContent).toContain('You stopped this.');
    expect(container.textContent).toContain('built part one');
    expect(container.textContent).not.toContain('Failed');
    expect(container.textContent).not.toContain('cwd:');
  });

  it('a refused one is not marked Failed; a real failure still is', () => {
    const refused = render(<ToolBody tool={bash('The user declined this action. Ask what they would like instead, or try a different approach.')} />);
    expect(refused.container.textContent).toContain('You said no');
    expect(refused.container.textContent).not.toContain('Failed');
    cleanup();
    const failed = render(<ToolBody tool={bash('boom\n[cwd: /w · exit 1]')} />);
    expect(failed.container.textContent).toContain('Failed');
  });
});
