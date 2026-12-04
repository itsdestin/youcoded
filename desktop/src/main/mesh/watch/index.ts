// Watching: the one door the service uses (design 5.5).
//
// HOW THE SERVICE STARTS IT (the service is not edited by this piece; this is the whole hookup):
//   const watching = startWatching({ link, port, isMember, nameOf, appVersion });
//   - in the Link's onFrame:   if (f.group === GROUP_WATCH) return void (await watching.onFrame(f));
//   - on link presence change: watching.client.setDevicePresent(deviceHex, online)
//   - when a chat produces an event on the host:  watching.router.publish(version, seq, push)
//   - when a chat's host changes:                 watching.router.chatMoved(version)
//   - when a device is removed:                   watching.router.dropDevice(deviceHex)
//   - to watch a chat hosted elsewhere:           watching.client.watch(hostDeviceHex, version)  (returns the proxy)
//   - on stop:                                    watching.stop()
import type { LinkFrame } from '../link';
import { SessionRouter, type RouterOptions } from './router';
import { WatchClient, type ClientOptions } from './proxy';
import { isWatchKind } from './wire';

export * from './wire';
export * from './policy';
export { SessionRouter, MAX_BEAT_LAG, type HostSessionPort, type RouterOptions } from './router';
export { WatchClient, SessionProxy, type ProxyState, type SendResult, type ProxyListener, type ClientOptions } from './proxy';
export { realClock, type WatchClock } from './clock';

export function startWatching(o: RouterOptions & { appVersion: string; client?: Partial<ClientOptions> }): { router: SessionRouter; client: WatchClient; onFrame(f: LinkFrame): Promise<boolean>; stop(): void } {
  const router = new SessionRouter(o);
  const client = new WatchClient({ link: o.link, appVersion: o.appVersion, clock: o.clock, log: o.log, ...o.client });
  router.start();
  return {
    router, client,
    // one frame goes to whichever side owns its kind; a kind that is not a watching kind is left to the caller
    async onFrame(f: LinkFrame): Promise<boolean> {
      if (!isWatchKind(f.header.kind)) return false;
      return (await router.onFrame(f)) || client.onFrame(f);
    },
    stop(): void { router.stop(); },
  };
}
