const SECURE_BACKENDS: Record<string, string> = {
  kwallet: 'kwallet', kwallet5: 'kwallet5', kwallet6: 'kwallet6', gnome_libsecret: 'gnome-libsecret',
};

/** No usable secure storage on this computer: an explainable reason that reaches the person as-is. Its own
 *  type because KeychainClient replaces a plain Error with a "try again" message that can never work here. */
export const NO_SECURE_STORAGE_MESSAGE = 'No secure password storage was found on this computer, so the key can\'t be saved safely. '
  + 'YouCoded keeps keys in GNOME Keyring or KDE Wallet: install or start one, then try again.';

export class NoSecureStorageError extends Error {
  constructor() {
    super(NO_SECURE_STORAGE_MESSAGE);
    this.name = 'NoSecureStorageError';
  }
}

/** Only non-secret startup metadata travels in argv/env. Explicit backend
 * selection preserves the parent's choice in an otherwise empty profile. */
export function keychainLaunchOptions(options: {
  packaged: boolean; appPath: string; name: string; backend: string; scratch: string; env: NodeJS.ProcessEnv;
}): { args: string[]; env: NodeJS.ProcessEnv } {
  const backend = SECURE_BACKENDS[options.backend];
  if (!backend) throw new NoSecureStorageError();
  const env = { ...options.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  // WHY: helper mode must be selected BEFORE normal app imports and side effects.
  env.YOUCODED_KEYCHAIN_HELPER = '1';
  env.YOUCODED_KEYCHAIN_NAME = options.name;
  env.YOUCODED_KEYCHAIN_SCRATCH = options.scratch;
  return {
    args: [...(options.packaged ? [] : [options.appPath]), `--password-store=${backend}`, `--user-data-dir=${options.scratch}`],
    env,
  };
}
