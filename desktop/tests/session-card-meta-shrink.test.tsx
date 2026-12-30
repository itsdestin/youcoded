// @vitest-environment jsdom
// The Resume row's bottom line gives way in a fixed order (live sixth run: a device label was cut while the project name still had room): the project name first (never below ~12 letters), then the device label; size and age never shrink.
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { SessionCardMeta } from '../src/renderer/components/SessionCardDetails';

describe('SessionCardMeta shrink order', () => {
  it('the project segment shrinks far faster than the device segment, and keeps a minimum', () => {
    const s = { projectPath: '/h/a-rather-long-project-name', missingProject: true, size: 230_000, lastModified: Date.now() - 3600_000, sessionId: 's' } as never;
    const { container } = render(<SessionCardMeta session={s} showProject device={<span>This computer</span>} />);
    const project = container.querySelector('[data-meta-segment="project"]') as HTMLElement;
    const device = container.querySelector('[data-meta-segment="device"]') as HTMLElement;
    expect(Number(project.style.flexShrink)).toBeGreaterThan(Number(device.style.flexShrink) * 10);
    // styling-hook: the floor is the name's grid track plus no min-w-0 on the segment (jsdom measures nothing)
    expect((project.querySelector('.grid') as HTMLElement).style.gridTemplateColumns).toBe('minmax(12ch, max-content) max-content');
    // styling-hook: the absent class is the floor itself; jsdom measures nothing
    expect(project.className).not.toContain('min-w-0');
  });
  it('with no device chip and the project here (the Mesh off), the row shrinks as it did before the Mesh', () => {
    const s = { projectPath: '/h/a-rather-long-project-name', size: 230_000, lastModified: Date.now() - 3600_000, sessionId: 's' } as never;
    const { container } = render(<SessionCardMeta session={s} showProject />);
    const project = container.querySelector('[data-meta-segment="project"]') as HTMLElement;
    // styling-hook: the shrink classes are the layout being tested; jsdom measures nothing
    expect(project.className).toBe('flex items-center gap-1 min-w-0');
    expect(project.getAttribute('style')).toBeNull();
  });
});
