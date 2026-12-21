// Where the iPhone app's open-source "source bundle" lives (GPL source offer, legal review 2026-12-21 item 1).
// WHY here: the About screen links it, and .github/workflows/ios-testflight.yml (job `source`) publishes it under this
// exact tag; ios/source-bundle/lib.mjs `sourceTag` is the third copy. desktop/tests/ios-release-workflows.test.ts pins all three together.
const RELEASES = 'https://github.com/itsdestin/youcoded/releases';

export function iosSourceTag(version: string, build: string): string {
  return `ios-source-${version}-${build}`;
}

/** The release page for this exact build. Without a build number (never on a real iPhone build) it falls back to the
 *  releases list filtered to source bundles, so the link still lands somewhere useful instead of a missing page. */
export function iosSourceUrl(version: string, build?: string): string {
  return build ? `${RELEASES}/tag/${iosSourceTag(version, build)}` : `${RELEASES}?q=ios-source`;
}
