/* eslint-disable no-template-curly-in-string -- WHY: assertions check literal GitHub Actions expressions, not JavaScript interpolation. */
// How the iPhone app is built and handed out (docs/ios-runtime.md, "Signing, TestFlight and the two copies").
// WHY pinned: until 2026-12-16 all of it started from pushes to one working branch, so it would have gone silently dead
// the day that branch was deleted, and the test iPhone's hardware ID was printed in public build logs.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { readSource } from './helpers/guard-scope';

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
    // A work branch's test build must never reach the key that uploads to TestFlight (Destin, 2026-12-21).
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
});
