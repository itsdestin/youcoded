// The ONE place that asks the system which addresses this device has. Everything that needs them asks here, so a platform that answers
// differently (or not at all) is handled once.
import os from 'node:os';

export type Interfaces = NodeJS.Dict<os.NetworkInterfaceInfo[]>;

export function deviceInterfaces(): Interfaces {
  // WHY this one refusal is "none known": Android does not let an app ask (the call throws "uv_interface_addresses returned Unknown system
  // error 13"). Without addresses there is no same-wifi path, and everything else must go on working.
  try { return os.networkInterfaces(); } catch (e) {
    if (e instanceof Error && e.message.includes('uv_interface_addresses')) return {};
    throw e;
  }
}
