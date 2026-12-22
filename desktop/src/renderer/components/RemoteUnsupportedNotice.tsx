// Says when a feature isn't bridged to remote access: the shim answers {ok:false,
// unsupported:true} and many call sites don't check, leaving empty panels. Once per feature per
// page load. A short floating notice that times out (nothing to do about it).

import { useEffect } from 'react';
import { REMOTE_UNSUPPORTED_EVENT, remoteFeatureIsPlural, type RemoteUnsupportedDetail } from '../remote-unsupported';
import { announce } from '../utils/announce';

/** Gather features one screen touches at once into ONE sentence. */
const GATHER_MS = 250;
const VISIBLE_MS = 6000;

/** "X only works on the computer running YouCoded for now." */
function remoteOnlyOnComputerMessage(features: string[]): string {
  const list = features.length <= 1 ? features[0] ?? '' : `${features.slice(0, -1).join(', ')} and ${features[features.length - 1]}`;
  return `${list} only ${features.length > 1 || remoteFeatureIsPlural(features[0] ?? '') ? 'work' : 'works'} on the computer running YouCoded for now.`;
}

export default function RemoteUnsupportedNotice() {
  useEffect(() => {
    // Gathered, else each replaces the last and flickers.
    let batch: string[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onUnsupported = (e: Event) => {
      const detail = (e as CustomEvent).detail as RemoteUnsupportedDetail | undefined;
      if (!detail) return;
      if (!batch.includes(detail.feature)) batch.push(detail.feature);
      if (timer) return;
      timer = setTimeout(() => {
        const features = batch; batch = []; timer = undefined;
        announce(remoteOnlyOnComputerMessage(features), { durationMs: VISIBLE_MS });
      }, GATHER_MS);
    };
    window.addEventListener(REMOTE_UNSUPPORTED_EVENT, onUnsupported);
    return () => { window.removeEventListener(REMOTE_UNSUPPORTED_EVENT, onUnsupported); if (timer) clearTimeout(timer); };
  }, []);
  return null;
}
