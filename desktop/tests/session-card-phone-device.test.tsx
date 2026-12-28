// @vitest-environment jsdom
// On a phone a "(Not Available)" folder filled the Resume row and the device name got no width: there the folder takes its own line. jsdom cannot measure, so this pins the rule; the picture is `chat/resume#mesh-not-available-phone`.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { SessionCardMeta } from '../src/renderer/components/SessionCardDetails';

afterEach(cleanup);
const project = (missing: boolean) => render(<SessionCardMeta showProject device={<span>Test laptop</span>} session={{ sessionId: 'a', name: 'n', projectSlug: 'p', projectPath: '/x/Trip planning', lastModified: 1, size: 1, missingProject: missing } as any} />)
  .container.querySelector('[data-meta-segment="project"]')!.className;

describe('a Resume row on a phone', () => {
  it('gives a "(Not Available)" folder its own line when a device is named', () => {
    expect(project(true)).toContain('max-sm:basis-full');
    cleanup();
    expect(project(false)).not.toContain('max-sm:basis-full');
  });
  it('leaves no dot at the start of a line for a chat that is already open', () => {
    const { container } = render(<SessionCardMeta showProject device={<span>Test laptop</span>} session={{ sessionId: 'a', name: 'n', projectSlug: 'p', projectPath: '/x/Trip', lastModified: 1, size: 1, open: true, missingProject: true } as any} />);
    const dots = [...container.querySelectorAll('span')].filter((e) => e.textContent === '·');
    expect(dots.map((d) => d.className.includes('max-sm:hidden'))).toEqual([true, true, false]); // before the folder, before the device, before the size
  });
});
