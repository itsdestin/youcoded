/* eslint-disable no-template-curly-in-string -- WHY: assertions check literal GitHub Actions expressions, not JavaScript interpolation. */
// How the iPhone app is built and handed out (docs/ios-runtime.md, "Signing, TestFlight and the two copies"): triggers
// must not hang on a deletable branch, and device identifiers stay out of public logs.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { readSource } from './helpers/guard-scope';
import { iosSourceTag } from '../src/shared/ios-source';

const root = join(__dirname, '..', '..');
const text = (name: string) => readSource(join(root, '.github', 'workflows', `${name}.yml`));
const workflow = (name: string) => parse(text(name));

describe('iPhone builds', () => {
  it('a release tag uploads to TestFlight, with the tag\'s version', () => {
    const w = workflow('ios-testflight');
    expect(w.on.push).toEqual({ tags: ['v*'] });
    const steps = w.jobs.upload.steps;
    const stamp = steps.findIndex((s: any) => s.name === 'Stamp version');
    expect(steps[stamp].run).toContain('NAME="${GITHUB_REF#refs/tags/v}"');
    expect(steps[stamp].run).toContain('NAME="${NAME%%-*}"'); // Apple refuses "1.4.0-beta.2"
    expect(stamp).toBeLessThan(steps.findIndex((s: any) => /build-resources/.test(s.run ?? '')));
  });

  it('TestFlight only ever gets the public copy; only the cable workflow builds the one with test tools', () => {
    expect(workflow('ios-testflight').jobs.upload.env.YOUCODED_IOS_TOOLS).toBe('0');
    expect(text('ios-testflight')).not.toMatch(/YOUCODED_IOS_TOOLS=1/);
    expect(workflow('ios-cable').jobs.build.env.YOUCODED_IOS_TOOLS).toBe('1');
  });

  it('no desktop or Android release waits for the iPhone', () => {
    for (const name of ['desktop-release', 'android-release']) expect(text(name)).not.toMatch(/ios-(testflight|beta|ci)/);
  });

  it('test builds sign with their own key holder; only releases reach the publishing key', () => {
    // A work branch's test build must never reach the TestFlight upload key.
    expect(workflow('ios-cable').jobs.build.environment).toBe('ios-test-builds');
    expect(workflow('ios-testflight').jobs.upload.environment).toBe('macos-signing');
    expect(text('ios-cable')).not.toMatch(/environment:\s*macos-signing/);
  });

  it('nothing is tied to a working branch', () => {
    for (const name of ['ios-testflight', 'ios-beta', 'ios-cable', 'ios-ci']) expect(text(name), name).not.toMatch(/session\//);
  });

  it('the test iPhone\'s hardware ID is a secret (hidden in logs), given to one step only', () => {
    const cable = text('ios-cable');
    expect(cable).not.toContain('vars.IOS_TEST_DEVICE_UDID');
    expect(cable.match(/secrets\.IOS_TEST_DEVICE_UDID/g)).toHaveLength(1);
    expect(workflow('ios-cable').jobs.build.env).not.toHaveProperty('IOS_TEST_DEVICE_UDID');
  });

  // GPL source offer: every TestFlight build gets its source published.
  it('every TestFlight build gets a source release, and a source failure can never stop the upload', () => {
    const w = workflow('ios-testflight');
    const src = w.jobs.source;
    expect(src.needs).toBe('upload'); // runs after the upload, so it cannot hold it back
    expect(w.jobs.upload.needs).toBeUndefined();
    expect(w.jobs.upload.outputs.version).toContain('steps.stamp.outputs.version');
    const runs = src.steps.map((s: any) => s.run ?? '').join('\n');
    expect(runs).toContain('ios/source-bundle/build.mjs');
    // Named from the version and build number, the same name the About screen links (src/shared/ios-source.ts).
    expect(runs).toContain('TAG="ios-source-$VERSION-$BUILD"');
    expect(src.env.BUILD).toBe('${{ github.run_number }}'); // the build number the app carries (YOUCODED_IOS_BUILD_NUMBER)
    expect(w.jobs.upload.env.YOUCODED_IOS_BUILD_NUMBER).toBe('${{ github.run_number }}');
    // Never the repo's "latest" release: the updater and the site read that.
    expect(runs).toContain('--prerelease --latest=false');
    // Loud: a failure step exists and runs on failure.
    expect(src.steps.some((s: any) => s.if === 'failure()' && /::error::/.test(s.run))).toBe(true);
    expect(src.permissions).toEqual({ contents: 'write' });
    expect(src.environment).toBeUndefined(); // no signing secrets anywhere near it
  });

  it('the licence texts go into the app, and the About link and the release name agree', () => {
    const build = readSource(join(root, 'ios', 'build-resources.sh'));
    expect(build).toContain('runtime/box/licenses/*');
    for (const f of ['GPL-2.0.txt', 'MPL-2.0.txt', 'Apache-2.0.txt', 'NOTICE.txt']) expect(existsSync(join(root, 'ios', 'runtime', 'box', 'licenses', f)), f).toBe(true);
    expect(iosSourceTag('1.4.0', '57')).toBe('ios-source-1.4.0-57');
    expect(readSource(join(root, 'desktop', 'src', 'renderer', 'components', 'AboutPopup.tsx'))).toContain('iosSourceUrl(version, build)');
  });

  it('the source release stays a draft until its files are on it, and the image must be readable', () => {
    const src = workflow('ios-testflight').jobs.source;
    const runs = src.steps.map((s: any) => s.run ?? '').join('\n');
    // release-watch flags files changed >6 h after PUBLISH; a late re-run must only ever touch a draft.
    expect(runs).toMatch(/gh release create[^\n]*--draft/);
    expect(runs).toContain('gh release edit "$TAG" --draft=false');
    expect(runs.indexOf('gh release upload')).toBeLessThan(runs.indexOf('--draft=false'));
    expect(runs).toContain('isDraft'); // an already-published release is left alone
    // A package list never checked against the real image must fail, not go out green.
    expect(runs).toContain('--require-image');
    const erofs = src.steps.find((s: any) => /erofs-utils/.test(s.run ?? ''));
    expect(erofs['continue-on-error']).toBeUndefined();
    const script = readSource(join(root, 'ios', 'source-bundle', 'build.mjs'));
    expect(script).toContain("'sudo', ['-n', 'fsck.erofs'");
    expect(script).toMatch(/if \(REQUIRE_IMAGE|else if \(REQUIRE_IMAGE\)/);
  });

  it('the recipe is run without credentials', () => {
    expect(readSource(join(root, 'ios', 'source-bundle', 'build.mjs'))).toMatch(/env: \{ PATH: process\.env\.PATH, HOME: TMP \}/);
  });

  it('the cable build compares the test iPhone\'s ID normalised and never prints it', () => {
    const cable = text('ios-cable');
    expect(cable).toContain('norm(d.attributes.udid) === norm(process.env.IOS_TEST_DEVICE_UDID)');
    expect(cable).toContain('.replace(/-/g, "").toLowerCase()');
  });
});

describe('the Mesh test copy', () => {
  const read = (p: string): string => readSource(join(root, p));
  it('is a second app, asked for by hand, and only ever a copy with the cable tools', () => {
    expect(read('ios/build-resources.sh')).toContain('a Mesh test copy needs YOUCODED_IOS_TOOLS=1');
    expect(workflow('ios-cable').jobs.build.env.YOUCODED_IOS_MESH_TEST).toBe("${{ inputs.mesh_test && '1' || '0' }}");
    for (const name of ['ios-testflight', 'ios-beta', 'ios-ci']) expect(text(name), name).not.toContain('MESH_TEST');
  });
  it('a release build reads no relay address from the phone', () => {
    const swift = read('ios/YouCoded/BackendRunner.swift');
    // the only mention of the file and of the variable is inside the cable-tools block
    const outside = swift.replace(/#if DEV_TOOLS[\s\S]*?#endif/g, '');
    expect(swift).toContain('mesh-test-relay');
    expect(outside).not.toContain('mesh-test-relay');
    expect(outside).not.toContain('YOUCODED_MESH_TRIAL_RELAY');
  });
});

it('the signing step of the cable build is a script bash can read (a stray apostrophe once ended it early, and it still reported success)', () => {
  const run = workflow('ios-cable').jobs.build.steps.find((s: { name?: string }) => s.name?.startsWith('Register')).run as string;
  if (process.platform !== 'win32') expect(spawnSync('bash', ['-n'], { input: run, encoding: 'utf8' }).status).toBe(0);
});
