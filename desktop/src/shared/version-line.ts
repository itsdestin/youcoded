/**
 * The "YouCoded <version>" line in Settings → About (desktop and Android). A test build sets
 * YOUCODED_BUILD_CHANNEL=BETA (desktop-test-build.yml) so it can be told apart from the release it installs over.
 * Android's `build` is the versionCode, hence a separate channel field.
 */
export function formatVersionLine(opts: {
  version?: string | null;
  build?: string;
  channel?: string;
}): string {
  const { build, channel } = opts;
  // A missing version shows nothing, never the word "undefined" or a dangling space.
  const version = opts.version && opts.version !== 'unknown' ? opts.version : '';
  if (!version) return 'YouCoded';
  if (channel) return `YouCoded v${version} (${channel})`;
  return `YouCoded ${version}${build ? ` · ${build}` : ''}`;
}
