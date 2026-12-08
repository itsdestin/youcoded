// @vitest-environment jsdom
// A chat this device only WATCHES carries tags from the other device's tag list. The answer to
// session:get-meta brings each applied tag's name and colour so the chip shows them, without
// adding anything to this device's own list.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import React from 'react';
import { SessionTagsChip } from '../src/renderer/components/tags/SessionTagsChip';
import { __resetTagRegistryForTests } from '../src/renderer/hooks/useTagRegistry';

afterEach(() => { cleanup(); __resetTagRegistryForTests(); delete (window as any).claude; });

describe('Session details tag chip on a watched chat', () => {
  it('shows the name of a tag this device has never heard of, and leaves its own tag list alone', async () => {
    const list = vi.fn(async () => []);
    (window as any).claude = {
      session: { getMeta: vi.fn(async () => ({ tags: ['tag_x'], note: '', flags: {}, tagDefs: [{ id: 'tag_x', label: 'Remote tag', color: 'tag-blue', archived: false, createdAt: 'now' }] })) },
      tags: { list, create: vi.fn(), update: vi.fn(), delete: vi.fn() },
      on: { tagsChanged: () => () => {}, sessionMetaChanged: () => () => {} },
    };
    render(<SessionTagsChip sessionId="s1" sessionName="n" />);
    await vi.waitFor(() => expect(screen.getByRole('button').getAttribute('aria-label')).toContain('Remote tag'));
    expect(list).toHaveBeenCalled();
    expect((window as any).claude.tags.create).not.toHaveBeenCalled();
  });
});
