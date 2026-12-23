// Where the iPhone app's GPL source bundle lives. The tag is also built by .github/workflows/ios-testflight.yml (job
// `source`) and ios/source-bundle/lib.mjs `sourceTag`; desktop/tests/ios-release-workflows.test.ts pins all three.
const RELEASES = 'https://github.com/itsdestin/youcoded/releases';

export function iosSourceTag(version: string, build: string): string {
  return `ios-source-${version}-${build}`;
}

/** The release page for this exact build; without a build number, the releases list filtered to source bundles. */
export function iosSourceUrl(version: string, build?: string): string {
  return build ? `${RELEASES}/tag/${iosSourceTag(version, build)}` : `${RELEASES}?q=ios-source`;
}
