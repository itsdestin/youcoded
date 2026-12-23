// Injected into the iPhone bundle only, so desktop source never knows about just-bash
// (setInAppSpawner, shell-registry.ts).
import { setInAppSpawner } from '../../../desktop/src/main/harness/shell-registry';
import { getGithubClient } from '../../../desktop/src/main/github-client';
import { hasHost, hostCall } from '../../../desktop/src/main/headless/host-bridge';
import { createInAppSpawner } from './adapter';

// Set by the bundle's own banner (build-backend.mjs): where a file of the compiled tree lives on this phone.
declare const __ycPath: (rel: string) => string;

setInAppSpawner(createInAppSpawner({
  workerPath: __ycPath('dist/ios-shell/worker.js'),
  // The app's saved GitHub sign-in, if any, read from the app's own store (github-client.ts) without starting a program.
  getTokens: async () => {
    const token = (await getGithubClient()?.getToken())?.token;
    return token ? { 'github.com': token } : {};
  },
  // A real ping, the devices that announce themselves, and Python (which runs in the page) come from the app itself.
  // A Python program may run for a long time before it answers; everything else is quick.
  askApp: hasHost() ? (method, params) => hostCall(method, params, method === 'pyRun' ? 31 * 60_000 : undefined) : undefined,
  // The same sign-in also says who the person is. GitHub's own no-reply address form keeps their real email private.
  getIdentity: async () => {
    const login = (await getGithubClient()?.status())?.login;
    return login ? { name: login, email: `${login}@users.noreply.github.com` } : undefined;
  },
}));
