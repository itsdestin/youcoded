// @vitest-environment jsdom
// The "Custom sound" picker opens the computer's own file dialog; on the iPhone it answered nothing (dead button).
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import React from 'react';
import { SoundCategorySection } from '../src/renderer/components/SettingsPanel';
import { DESKTOP_WINDOW_CAPABILITIES, IOS_LOCAL_CAPABILITIES } from '../src/shared/capabilities';

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('Custom sound button', () => {
  const ui = () => <SoundCategorySection category={'ready'} label="Reply" description="d" />;
  it('is offered on the computer', () => {
    (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES };
    render(ui());
    expect(screen.queryByRole('button', { name: /Custom sound/ })).not.toBeNull();
  });
  it('is hidden on the iPhone', () => {
    (window as any).claude = { capabilities: IOS_LOCAL_CAPABILITIES };
    render(ui());
    expect(screen.queryByRole('button', { name: /Custom sound/ })).toBeNull();
  });
});
