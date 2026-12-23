// @vitest-environment jsdom
// Card #139: the files drawer's Remove ✕ only showed under a pointer, which a finger does not have.
import { describe, expect, it, afterEach, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

vi.mock('../src/renderer/components/ArtifactThumbnail', () => ({ ArtifactThumbnail: () => null }));

import { ArtifactListItem } from '../src/renderer/components/session-drawer/file-row';

afterEach(cleanup);

describe('files drawer row', () => {
  it('keeps Remove visible on a touch screen', () => {
    const artifact = { id: 'a', path: '/p/report.docx', versions: [], lastModified: '2026-01-01T00:00:00Z' } as never;
    render(<ArtifactListItem artifact={artifact} projectRoot="/p" isActive={false} isDeleted={false} sessionId="s" onSelectId={() => {}} onRemoveId={() => {}} />);
    // `.touch-reveal` is the stylesheet's "no hover here, so stay visible".
    expect(screen.getByRole('button', { name: /^Remove report.docx from this list/ }).className).toContain('touch-reveal');
  });
});
