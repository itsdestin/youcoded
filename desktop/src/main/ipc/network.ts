// network.ts — the app's own "is this computer online?" check, one table entry.
//
// Lets sign-in and first-run screens tell "no internet" from an account problem; never throws.
// Refused to a visiting phone (reaching the computer proves it is online); the Android app's own
// screen still gets the check.
import { IPC } from '../../shared/backend-contract';
import { checkInternet } from '../network-check';
import { defineChannel, type MainChannelDef } from './channel-def';

export const networkChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.NETWORK_CHECK, kind: 'handle', remoteAllowed: false, handler: async () => ({ online: await checkInternet() }) }),
];
