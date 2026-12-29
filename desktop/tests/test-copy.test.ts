// The test copy runs beside the real app on a computer in daily use: it must reach none of its folders,
// sign-ins or updates.
import { describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { isTestCopy, isTestCopyPackage, testCopyPlan, askForRelayFile, testCopyFolderRefusal, TEST_COPY_APP_ID, TEST_COPY_NAME } from '../src/main/test-copy';

const desktop = path.join(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(desktop, p), 'utf8');

describe('the test copy', () => {
  const plan = testCopyPlan({
    realHome: 'C:\\Users\\a', appData: 'C:\\Users\\a\\AppData\\Roaming', platform: 'win32',
    env: { Path: 'C:\\Windows', CLAUDE_CONFIG_DIR: 'C:\\Users\\a\\.claude', ANTHROPIC_API_KEY: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x', GITHUB_TOKEN: 'x' },
    exists: () => true,
  });

  it('moves the home and data folders', () => {
    expect(plan.home).toBe('C:\\Users\\a\\YouCodedMeshTest');
    expect(plan.userData).toBe(`C:\\Users\\a\\AppData\\Roaming\\${TEST_COPY_NAME}`);
    expect([plan.set.HOME, plan.set.USERPROFILE]).toEqual([plan.home, plan.home]);
    for (const k of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR']) expect(plan.set[k].startsWith(plan.home)).toBe(true);
    // The name single-instance.ts builds from the profile must be the same folder.
    expect(`youcoded-${plan.set.YOUCODED_PROFILE}`).toBe(TEST_COPY_NAME);
    expect(Number(plan.set.YOUCODED_PORT_OFFSET)).toBeGreaterThan(0);
  });

  it('lends no sign-in from the computer', () => {
    expect(plan.set.GH_TOKEN).toBeTruthy();
    expect(plan.set.GIT_CONFIG_VALUE_0).toBe('');
    expect(plan.unset.sort()).toEqual(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'GITHUB_TOKEN']);
    const mac = testCopyPlan({ realHome: '/Users/a', appData: '/Users/a/Library/Application Support', platform: 'darwin', env: {}, exists: () => false });
    expect(mac.set.CLAUDE_CONFIG_DIR).toBe('/Users/a/YouCodedMeshTest/.claude');
  });

  it('opens only folders of its own, and keeps its own temporary folder', () => {
    const env = { YOUCODED_TEST_COPY: '1', HOME: path.join(desktop, 'tests'), YOUCODED_TEST_USERDATA: path.join(desktop, 'scripts') };
    for (const own of [env.HOME, path.join(env.HOME, 'a'), path.join(env.YOUCODED_TEST_USERDATA, 'b')]) expect(testCopyFolderRefusal(own, env)).toBeNull();
    for (const outside of [desktop, path.join(desktop, 'src')]) expect(testCopyFolderRefusal(outside, env)).toContain('test copy');
    expect(testCopyFolderRefusal(desktop, {})).toBeNull();
    for (const k of ['TEMP', 'TMP', 'TMPDIR']) expect(plan.set[k].startsWith(plan.home)).toBe(true);
    expect(plan.set.GIT_SSH_COMMAND).toBeTruthy();
  });

  it('adds no real folder to the project list', async () => {
    vi.stubEnv('YOUCODED_TEST_COPY', '1');
    vi.stubEnv('HOME', path.join(desktop, 'tests'));
    try {
      const { addFolder } = await import('../src/main/folders-service');
      expect(() => addFolder(path.join(desktop, 'src'), undefined, path.join(desktop, 'tests', 'no-such-list.json'))).toThrow('test copy');
    } finally { vi.unstubAllEnvs(); }
  });

  it('refuses to move a real folder into itself when sync is turned on', async () => {
    vi.stubEnv('YOUCODED_TEST_COPY', '1');
    vi.stubEnv('HOME', path.join(desktop, 'tests'));
    try {
      const { syncSpacesImportProject } = await import('../src/main/sync-spaces/service');
      const result = await syncSpacesImportProject(path.join(desktop, 'src'), 'src', []);
      expect(result).toMatchObject({ ok: false });
      expect('error' in result && result.error).toContain('test copy');
    } finally { vi.unstubAllEnvs(); }
  });

  it('keeps the computer\'s own PATH first', () => {
    expect(plan.set.Path.split(';')[0]).toBe('C:\\Windows');
  });

  it('finds the tools the normal app installed for this user', () => {
    for (const tool of ['\\.local\\bin', '\\.youcoded\\git\\cmd', '\\.youcoded\\node']) expect(plan.set.Path).toContain(tool);
  });

  it('is known by its packaged marker or name, and nothing else', () => {
    expect(isTestCopyPackage({ name: 'youcoded' })).toBe(false);
    expect(isTestCopyPackage({ name: TEST_COPY_NAME })).toBe(true);
    expect(isTestCopyPackage({ youcodedTestCopy: true })).toBe(true);
    expect(isTestCopy({})).toBe(false);
  });

  it('has its own identity, zip targets and no installer', () => {
    const config = read('electron-builder.mesh-test.yml');
    expect(config).toMatch(new RegExp(`^appId: ${TEST_COPY_APP_ID}$`, 'm'));
    expect(config).toMatch(new RegExp(`name: ${TEST_COPY_NAME}`));
    expect(config).not.toMatch(/target: (nsis|dmg)/);
    // The real build stays untouched.
    expect(read('electron-builder.yml')).toMatch(/^appId: com\.youcoded\.desktop$/m);
  });

  it('asks once for the address file when none came with it', async () => {
    const showOpenDialog = vi.fn(async () => ({ canceled: true, filePaths: [] }));
    await askForRelayFile({ showOpenDialog }, {});
    expect(showOpenDialog).not.toHaveBeenCalled();
    await askForRelayFile({ showOpenDialog }, { YOUCODED_TEST_COPY: '1', YOUCODED_MESH_TRIAL_RELAY: 'ws://x' });
    expect(showOpenDialog).not.toHaveBeenCalled();
    await askForRelayFile({ showOpenDialog }, { YOUCODED_TEST_COPY: '1' });
    expect(showOpenDialog).toHaveBeenCalledTimes(1);
  });
});
