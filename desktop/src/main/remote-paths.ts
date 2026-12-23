import path from 'path';
import os from 'os';

/**
 * Where remote access keeps its files, scoped by profile so a dev instance cannot touch the
 * built app's. The profile is an argument so tests can use two.
 */
export function remoteProfile(env: NodeJS.ProcessEnv = process.env): string {
  return env.YOUCODED_PROFILE ?? '';
}

function scoped(home: string, base: string, ext: string, profile: string): string {
  return path.join(home, '.claude', profile ? `${base}.${profile}.${ext}` : `${base}.${ext}`);
}

export function remoteConfigPath(profile = remoteProfile(), home = os.homedir()): string {
  return scoped(home, 'youcoded-remote', 'json', profile);
}

/** Paired devices. Must not reuse the name `.remote-tokens.json` (an older, incompatible format). */
export function remoteDeviceStorePath(profile = remoteProfile(), home = os.homedir()): string {
  return scoped(home, '.remote-devices', 'json', profile);
}
