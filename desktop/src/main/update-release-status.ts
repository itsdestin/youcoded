// update-release-status.ts — turning GitHub's "latest release" answer into what
// the update pill and the Update button act on.
// Pure, so the whole path (is it newer, which file suits this computer, where the signed manifest is) is
// testable against a release listing.

import { compareVersions } from './update-manifest-verify';
import type { LinuxInstallKind } from './linux-install-kind';

interface ReleaseAssetJson {
  name: string;
  browser_download_url: string;
}

export interface ReleaseJson {
  tag_name?: unknown;
  html_url?: unknown;
  assets?: unknown;
  /** GitHub's own flag. A beta published by hand carries `prerelease: true`. */
  prerelease?: unknown;
  /** A draft is invisible to everyone and has no tag yet — never an offer. */
  draft?: unknown;
}

export interface UpdateStatus {
  current: string;
  latest: string;
  update_available: boolean;
  download_url: string | null;
  manifest_url: string | null;
  signature_url: string | null;
  tag: string | null;
  /** Downloaded, verified and waiting for a restart. These flags are added by getUpdateStatus, not the parser. */
  downloaded?: boolean;
  /** Installing needs an administrator (Linux package; Mac not writable; Windows per-machine). */
  needs_password?: boolean;
  /** No in-app install here (unpackaged; Mac bundle misnamed/translocated; AppImage folder read-only). */
  install_refused?: boolean;
  /** pacman owns this copy under another name (AUR youcoded-bin): no download; use the package manager. */
  managed_by_other_package?: boolean;
  /** A person's quit would install it: staged, not refused, under the failure limit. */
  installs_on_quit?: boolean;
  /** Installing this version was tried and the app came back older. Present only when true. */
  failed_before?: boolean;
}

/** The file a Linux install of each kind can actually apply to itself. */
const LINUX_ASSET_SUFFIX: Record<LinuxInstallKind, string> = {
  appimage: '.AppImage',
  pacman: '.pacman',
  // Never downloaded (the install is refused), but the release still has to be recognised as
  // "an update exists" so the person is told; the portable file is what stands in.
  'pacman-other': '.AppImage',
  deb: '.deb',
  rpm: '.rpm',
  // A dev checkout, a tarball, Nix: nothing owns the binary, so the portable
  // AppImage is the only thing that could stand in.
  unknown: '.AppImage',
};

/** The installer this computer would download from a release, if it has one. */
function pickInstallerAsset(
  assets: ReleaseAssetJson[],
  platform: NodeJS.Platform,
  arch: string,
  linuxKind: LinuxInstallKind = 'unknown',
  translated = false,
): ReleaseAssetJson | undefined {
  if (platform === 'win32') return assets.find((a) => a.name.endsWith('.exe'));
  if (platform === 'darwin') {
    // Two dmgs in no fixed order. `translated` (app.runningUnderARM64Translation) moves an Apple-silicon Mac
    // running the Intel build (arch 'x64') onto its native one.
    const wantArm = arch === 'arm64' || translated;
    // No fallback to the other dmg: it will not run. A missing file means the release is mid-build.
    return assets.find((a) => a.name.endsWith('.dmg') && a.name.includes('arm64') === wantArm);
  }
  // One suffix per install kind, no AppImage fallback: a package install cannot apply one.
  const suffix = LINUX_ASSET_SUFFIX[linuxKind];
  return assets.find((a) => a.name.endsWith(suffix));
}

/** The well-formed assets of a release, ignoring anything GitHub shaped oddly. */
function readAssets(release: ReleaseJson | null | undefined): ReleaseAssetJson[] {
  return Array.isArray(release?.assets)
    ? (release!.assets as unknown[]).filter((a): a is ReleaseAssetJson =>
        !!a && typeof (a as ReleaseAssetJson).name === 'string'
        && typeof (a as ReleaseAssetJson).browser_download_url === 'string')
    : [];
}

/**
 * Is this version a pre-release? `1.3.0-beta.77` yes, `1.3.0` no — the same
 * `-suffix` rule `compareVersions` sorts by, so "is a beta" and "sorts below
 * its release" can never disagree.
 */
export function isPreRelease(version: string): boolean {
  return version.replace(/^v/, '').split('+')[0].includes('-');
}

/** The signed-release files. A release must carry BOTH to be offered (contract R13). The ONLY place their names
 *  are written: youcoded-admin's release-skill test reads this file to check the brake procedure names them. */
function signedFiles<T extends { name: string }>(assets: ReadonlyArray<T>): { manifest: T | undefined; signature: T | undefined } {
  return {
    manifest: assets.find((a) => a.name === 'youcoded-release.json'),
    signature: assets.find((a) => a.name === 'youcoded-release.json.sig'),
  };
}
function hasSignedFiles(assets: ReadonlyArray<{ name: string }>): boolean {
  const { manifest, signature } = signedFiles(assets);
  return !!manifest && !!signature;
}

/**
 * Picks the release to offer from a `/releases` listing: `/releases/latest` omits pre-releases, so betas
 * would never see the next beta. Highest version wins, so re-publishing an old tag walks nobody back.
 */
export function selectRelease(
  releases: unknown,
  opts: { includePrereleases: boolean; platform: NodeJS.Platform; arch: string; linuxKind?: LinuxInstallKind; translated?: boolean },
): ReleaseJson | null {
  if (!Array.isArray(releases)) return null;
  let best: ReleaseJson | null = null;
  let bestVersion = '';
  for (const entry of releases) {
    if (!entry || typeof entry !== 'object') continue;
    const release = entry as ReleaseJson;
    const tagName = typeof release.tag_name === 'string' ? release.tag_name : '';
    if (!tagName) continue;
    if (release.draft === true) continue;
    if (release.prerelease === true && !opts.includePrereleases) continue;
    // No installer for this computer (a fresh tag is briefly without assets): not an offer.
    if (!pickInstallerAsset(readAssets(release), opts.platform, opts.arch, opts.linuxKind, opts.translated)) continue;
    // A release without its signed files is pulled: it must not hide the good one below it.
    if (!hasSignedFiles(readAssets(release))) continue;
    const version = tagName.replace(/^v/, '');
    if (!best || compareVersions(version, bestVersion) > 0) {
      best = release;
      bestVersion = version;
    }
  }
  return best;
}

/**
 * Read one release object into the status the pill and the Update button act on.
 * Returns null when the body is not a release at all (GitHub's rate-limit reply
 * has no tag) so the caller keeps what it already knew instead of announcing a
 * blank version.
 */
export function readReleaseStatus(
  release: ReleaseJson | null | undefined,
  currentVersion: string,
  platform: NodeJS.Platform,
  arch: string,
  linuxKind: LinuxInstallKind = 'unknown',
  translated = false,
): UpdateStatus | null {
  const tagName = typeof release?.tag_name === 'string' ? release.tag_name : '';
  if (!tagName) return null;
  const latestVersion = tagName.replace(/^v/, '');
  const assets = readAssets(release);
  const htmlUrl = typeof release?.html_url === 'string' ? release.html_url : null;
  const installer = pickInstallerAsset(assets, platform, arch, linuxKind, translated);

  return {
    current: currentVersion,
    latest: latestVersion,
    // Needs this computer's installer (a release exists before its desktop files land) and the signed files
    // (deleting them is how a release is pulled); else Update could only fail.
    update_available: compareVersions(latestVersion, currentVersion) > 0 && !!installer && hasSignedFiles(assets),
    // No installer yet → the release page, which is what "Open in browser" shows.
    download_url: installer?.browser_download_url ?? htmlUrl,
    // The app refuses to launch what it cannot verify against these.
    manifest_url: signedFiles(assets).manifest?.browser_download_url ?? null,
    signature_url: signedFiles(assets).signature?.browser_download_url ?? null,
    tag: tagName,
  };
}
