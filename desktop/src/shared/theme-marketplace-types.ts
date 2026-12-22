/**
 * Types for the Theme Marketplace registry and filtering.
 * Used by both the main process (provider) and renderer (UI).
 */


export interface ThemeRegistryEntry {
  slug: string;
  name: string;
  author: string;
  dark: boolean;
  description?: string;
  /** URL to a preview image (PNG) hosted on GitHub Pages */
  preview?: string;
  /** Subset of token colors for rendering CSS-based preview cards */
  previewTokens?: {
    canvas: string;
    panel: string;
    accent: string;
    'on-accent': string;
    fg: string;
    'fg-muted': string;
    edge: string;
  };
  version?: string;
  created?: string;
  updated?: string;
  /** 'youcoded-core' = official theme, 'community' = user-submitted */
  source: 'youcoded-core' | 'community';
  /** Auto-detected features: wallpaper, particles, glassmorphism, custom-font, custom-icons, mascot, custom-css */
  features: string[];
  /** URL to the raw manifest.json for download */
  manifestUrl: string;
  /** Map of relative asset path → download URL */
  assetUrls?: Record<string, string>;
  // SHA-256 of every downloadable file, keyed like assetUrls plus "manifest.json" (from wecoded-themes'
  // build-registry.py); the installer refuses a mismatch. Older registries have none.
  fileHashes?: Record<string, string>;
  /**
   * sha256v2:<hex> (older themes sha256:<hex>; main/theme-content-hash.ts) of manifest + assets (not preview.png or
   * ephemeral fields), to detect drift from the local source. Entries without it are treated as matching.
   */
  contentHash?: string;
}

/**
 * Where a user-authored theme stands relative to the marketplace. Derived fresh on every detail open (registry, PR,
 * local hash), never persisted, so it self-heals.
 */
export type PublishState =
  | { kind: 'draft' }
  | { kind: 'in-review'; prNumber: number; prUrl: string }
  | { kind: 'published-current'; marketplaceUrl: string }
  | { kind: 'published-drift'; marketplaceUrl: string }
  | { kind: 'unknown'; reason: string };

export interface ThemeRegistryIndex {
  version: number;
  generatedAt: string;
  themes: ThemeRegistryEntry[];
}

export interface ThemeMarketplaceFilters {
  query?: string;
  source?: 'youcoded-core' | 'community' | 'all';
  mode?: 'dark' | 'light' | 'all';
  features?: string[];
  sort?: 'newest' | 'name';
}

/** Result returned to the renderer with installation status annotated */
export type ThemeRegistryEntryWithStatus = ThemeRegistryEntry & {
  installed: boolean;
  /** A locally-built theme with no registry entry: drives the "Local" badge and permanent-delete copy. Not the same as
   *  `installed` (manifest.json on disk). */
  isLocal?: boolean;
  /** Ships inside the app: always installed, no uninstall/update/like. Added by the renderer, never main. */
  isBuiltin?: boolean;
};
