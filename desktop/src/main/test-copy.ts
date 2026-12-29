// The side-by-side test copy (electron-builder.mesh-test.yml): installs over nothing and keeps everything it
// writes in folders of its own, on a computer where the real YouCoded is in daily use.
// Applied before any other module loads, because many read the home folder once, at load.
import fs from 'fs';
import os from 'os';
import path from 'path';

export const TEST_COPY_NAME = 'youcoded-mesh-test';
export const TEST_COPY_TITLE = 'YouCoded Mesh test';
export const TEST_COPY_APP_ID = 'com.youcoded.meshtest';
export const TEST_COPY_HOME_DIR = 'YouCodedMeshTest';
/** Equals userData after single-instance.ts applies YOUCODED_PROFILE. */
const PROFILE = 'mesh-test';
const PORT_OFFSET = '700';
const RELAY_FILE = 'mesh-relay.txt';
export const REFUSED_INSTALL = "This is a test copy of YouCoded, so it doesn't install or sign in to anything on this computer.";

export function isTestCopy(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.YOUCODED_TEST_COPY === '1';
}

/** True when the packaged app.json marks this build. The name alone also counts, so a lost marker cannot make it act as the real app. */
export function isTestCopyPackage(pkg: { name?: unknown; youcodedTestCopy?: unknown }): boolean {
  return pkg.youcodedTestCopy === true || pkg.name === TEST_COPY_NAME;
}

export interface TestCopyInput {
  realHome: string;
  appData: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists: (p: string) => boolean;
}

/** Every folder and variable the copy runs with. Pure, so the build check can ask the packaged code the same question. */
export function testCopyPlan({ realHome, appData, platform, env, exists }: TestCopyInput): {
  home: string; userData: string; set: Record<string, string>; unset: string[];
} {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const home = p.join(realHome, TEST_COPY_HOME_DIR);
  const userData = p.join(appData, TEST_COPY_NAME);
  const set: Record<string, string> = {
    YOUCODED_TEST_COPY: '1',
    // Kept for child processes of this app, which start with the private home already in place.
    YOUCODED_TEST_REAL_HOME: realHome,
    YOUCODED_TEST_REAL_APPDATA: appData,
    YOUCODED_TEST_USERDATA: userData,
    HOME: home,
    USERPROFILE: home,
    YOUCODED_PROFILE: PROFILE,
    YOUCODED_BUNDLED_UPGRADE: '1',
    YOUCODED_DEV_LABEL: 'Mesh test',
    YOUCODED_PORT_OFFSET: PORT_OFFSET,
    XDG_CONFIG_HOME: p.join(home, '.config'),
    XDG_DATA_HOME: p.join(home, '.local', 'share'),
    XDG_CACHE_HOME: p.join(home, '.cache'),
    XDG_STATE_HOME: p.join(home, '.local', 'state'),
    GH_CONFIG_DIR: p.join(home, '.config', 'gh'),
    // `gh` and git keep sign-ins in the system keychain, which a private home does not hide. A token in the
    // environment outranks the keychain (and stops `gh auth login` from storing one); an empty helper resets git's.
    GH_TOKEN: 'test-copy-has-no-github',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    // ssh finds the person's keys whatever HOME says, so git gets no ssh at all.
    GIT_SSH_COMMAND: 'test-copy-has-no-ssh',
    DISABLE_AUTOUPDATER: '1',
  };
  const unset = Object.keys(env).filter((k) => /^(GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|SSH_AUTH_SOCK|GIT_SSH|GIT_ASKPASS|SSH_ASKPASS|CLAUDE_CONFIG_DIR|LLAMA_CACHE|HF_HOME|HF_HUB_CACHE|HUGGINGFACE_HUB_CACHE|OLLAMA_MODELS|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY|OPENROUTER_API_KEY|YOUCODED_SUPERHOST_UPDATES)$/.test(k) || /^CLAUDE_CODE_.*(TOKEN|KEY|SECRET|OAUTH|AUTH)/.test(k));
  if (platform === 'win32') {
    set.APPDATA = p.join(home, 'AppData', 'Roaming');
    set.LOCALAPPDATA = p.join(home, 'AppData', 'Local');
    set.HOMEDRIVE = home.slice(0, 2);
    set.HOMEPATH = home.slice(2);
  }
  // The real app keeps a downloaded, waiting update in the temporary folder.
  set.TMPDIR = set.TEMP = set.TMP = platform === 'win32' ? p.join(set.LOCALAPPDATA, 'Temp') : p.join(home, 'tmp');
  // A Mac names Claude Code's keychain entry after this folder; without it the copy would share the real one.
  if (platform === 'darwin') set.CLAUDE_CONFIG_DIR = p.join(home, '.claude');

  // Programs already on this computer are run from where they are (the private home hides their folders);
  // appended, so nothing outranks what the computer's own PATH finds.
  const tools = platform === 'win32'
    ? [p.join(realHome, '.local', 'bin'), p.join(realHome, '.youcoded', 'git', 'cmd'), p.join(realHome, '.youcoded', 'node')]
    : [p.join(realHome, '.local', 'bin'), ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])];
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  set[pathKey] = [env[pathKey] ?? '', ...tools.filter(exists)].filter(Boolean).join(p.delimiter);
  const bash = p.join(realHome, '.youcoded', 'git', 'bin', 'bash.exe');
  if (platform === 'win32' && !env.CLAUDE_CODE_GIT_BASH_PATH && exists(bash)) set.CLAUDE_CODE_GIT_BASH_PATH = bash;
  return { home, userData, set, unset };
}

/** The one rule for folders, asked wherever a chat, project, automation or page is given one: the test copy
 *  works only inside folders of its own, so it cannot write into, share or move anything the real app uses. */
export function testCopyFolderRefusal(folder: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isTestCopy(env)) return null;
  const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const inside = [env.HOME, env.YOUCODED_TEST_USERDATA].some((own) => {
    if (!own) return false;
    const rel = path.relative(real(own), real(folder));
    return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  });
  return inside ? null : `This is a test copy of YouCoded, so it only opens folders inside ${env.HOME}.`;
}

interface AppLike {
  getPath(name: 'appData'): string;
  setPath(name: 'home' | 'userData' | 'documents' | 'downloads' | 'desktop' | 'pictures' | 'music' | 'videos', value: string): void;
}

/** Where the relay address may be: the copy's home, then beside the app. */
function relayCandidates(home: string): string[] {
  const exeDir = path.dirname(process.execPath);
  const beside = process.platform === 'darwin' ? path.resolve(exeDir, '..', '..', '..') : exeDir;
  return [path.join(home, RELAY_FILE), path.join(beside, RELAY_FILE)];
}

function readRelay(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8').trim() || null; } catch { return null; } // benign: no file there
}

/** Throws rather than continue half-isolated. Does nothing in every other build. */
export function applyTestCopy(app?: AppLike): void {
  let pkg: { name?: unknown; youcodedTestCopy?: unknown };
  try { pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')); } catch { return; } // benign: no app.json means a source run, which is never the test copy
  if (!isTestCopyPackage(pkg)) return;
  // Named through a variable: the runtime core imports this file and must show no import of Electron.
  const shell = 'electron';
  const electronApp = app ?? (require(shell) as { app: AppLike }).app;
  const env = process.env;
  const plan = testCopyPlan({
    realHome: env.YOUCODED_TEST_REAL_HOME || os.homedir(),
    appData: env.YOUCODED_TEST_REAL_APPDATA || electronApp.getPath('appData'),
    platform: process.platform,
    env,
    exists: fs.existsSync,
  });
  for (const dir of [plan.home, plan.userData, plan.set.APPDATA, plan.set.LOCALAPPDATA, plan.set.CLAUDE_CONFIG_DIR, plan.set.TMPDIR]) {
    if (dir) fs.mkdirSync(dir, { recursive: true });
  }
  // A Mac finds its keychain through the home folder; unlinked, it offers to reset the keychain. The copy's
  // own entries carry its own names.
  if (process.platform === 'darwin') {
    const link = path.join(plan.home, 'Library', 'Keychains');
    if (!fs.existsSync(link)) {
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.join(plan.set.YOUCODED_TEST_REAL_HOME, 'Library', 'Keychains'), link);
    }
  }
  for (const k of plan.unset) delete env[k];
  Object.assign(env, plan.set);
  electronApp.setPath('home', plan.home);
  electronApp.setPath('userData', plan.userData);
  // Windows fails to start without a Documents folder under the private home, and Windows and a Mac can
  // answer with the person's real folders, so each is made here and named outright.
  for (const [name, folder] of [['documents', 'Documents'], ['downloads', 'Downloads'], ['desktop', 'Desktop'], ['pictures', 'Pictures'], ['music', 'Music'], ['videos', 'Videos']] as const) {
    const dir = path.join(plan.home, folder);
    fs.mkdirSync(dir, { recursive: true });
    electronApp.setPath(name, dir);
  }
  try { fs.writeFileSync(path.join(plan.userData, 'mesh-switch.json'), '{"enabled":true}\n', { flag: 'wx' }); } catch { /* benign: already there */ }
  for (const file of relayCandidates(plan.home)) {
    const url = readRelay(file);
    if (url) { env.YOUCODED_MESH_TRIAL_RELAY = url; break; }
  }
}

interface DialogLike {
  showOpenDialog(o: { title: string; message: string; properties: ['openFile']; filters: { name: string; extensions: string[] }[] }): Promise<{ canceled: boolean; filePaths: string[] }>;
}

/** Ask for the address file when none was found: a Mac runs a downloaded app from a hidden folder, where
 *  nothing sits beside it. Kept in the copy's home, so it is asked once. */
export async function askForRelayFile(dialog: DialogLike, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!isTestCopy(env) || env.YOUCODED_MESH_TRIAL_RELAY) return;
  const picked = await dialog.showOpenDialog({
    title: `Choose ${RELAY_FILE}`,
    message: `Choose the ${RELAY_FILE} file that came with this test copy.`,
    properties: ['openFile'],
    filters: [{ name: 'Text', extensions: ['txt'] }],
  });
  const url = picked.canceled ? null : readRelay(picked.filePaths[0]);
  if (!url || !env.HOME) return;
  fs.writeFileSync(path.join(env.HOME, RELAY_FILE), `${url}\n`);
  env.YOUCODED_MESH_TRIAL_RELAY = url;
}
