import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { readSource } from './helpers/guard-scope';

const components = join(__dirname, '..', 'src', 'renderer', 'components', 'marketplace');

describe('Marketplace Details outer shell', () => {
    // Every detail page uses the shared popup (Dialog), never a hand-made panel with its own header.
  it('builds every detail page on the shared popup', () => {
    const shell = readSource(join(components, 'DetailPage.tsx'));
    // Imports the shared popup from ui (the exact import list grows: InstallFailed's Button + Callout).
    expect(shell).toMatch(/import \{[^}]*\bDialog\b[^}]*\} from '\.\.\/ui';/);
    expect(shell).toMatch(/<Dialog open onClose=\{onClose\} title=\{title\} size="wide"/);
    for (const file of ['MarketplaceDetailOverlay.tsx', 'IntegrationDetailOverlay.tsx']) {
      const source = readSource(join(components, file));
      expect(source).toContain('<DetailPage');
      expect(source).not.toContain('OverlayPanel');
    }
  });

  it('closes with the ✕, never the words "Esc · Close"', () => {
    // decisions B-1: Marketplace's "Esc · Close" text conforms to the drawn ✕.
    for (const file of ['DetailPage.tsx', 'MarketplaceDetailOverlay.tsx', 'IntegrationDetailOverlay.tsx', 'FileViewerOverlay.tsx']) {
      expect(readSource(join(components, file))).not.toContain('Esc · Close');
    }
  });

  it('gives the scrolling chip row vertical room so chip borders are not clipped', () => {
        // A sideways-scrolling row clips at its content edge and at 1.5× cut the chips' border: padding inside the clip,
        // cancelled by negative margin. jsdom has no layout, so this pins the classes.
    const shell = readSource(join(components, 'FactChips.tsx'));
    expect(shell).toMatch(/data-detail-chips[^>]*className="[^"]*overflow-x-auto[^"]*\bpy-1 -my-1\b/s);
  });
});
