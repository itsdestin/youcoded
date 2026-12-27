// @vitest-environment jsdom
// A device that knows it is behind says by how much, not only that the other one is off.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MeshPromptDialog } from '../src/renderer/components/MeshChatBits';

afterEach(cleanup);
const prompt = (behindBy?: number) => ({ kind: 'offline' as const, busy: false, failure: null, fact: { chatId: 'claude-code:a', deviceName: 'Desktop', runtime: 'claude-code', contents: 'partial', behindBy } });

describe('the offline popup', () => {
  it('names how many newer lines the offline device has', () => {
    render(<MeshPromptDialog prompt={prompt(120) as never} onContinue={() => {}} onClose={() => {}} />);
    expect(screen.getByText(/Desktop has 120 newer lines and is offline/)).toBeInTheDocument();
  });
  it('says only that it is offline when nothing is known to be missing', () => {
    render(<MeshPromptDialog prompt={prompt() as never} onContinue={() => {}} onClose={() => {}} />);
    expect(screen.queryByText(/newer line/)).not.toBeInTheDocument();
  });
});
