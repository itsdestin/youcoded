// What the Android app's own assistant is doing, for screens drawn before it is up. Fed by the app
// (HostJsBridge.backendJson) over the page's direct line to it, because the assistant itself cannot answer yet.
import { useSyncExternalStore } from 'react';
import { lastComputer } from './last-computer';
import { phoneOs } from './android-page';

export type PhoneBackend =
  | { state: 'starting'; /** How far unpacking is; null when nothing is being unpacked. */ percent: number | null }
  | { state: 'ready' }
  | { state: 'failed'; outOfSpace: boolean; detail: string };

let current: PhoneBackend = { state: 'starting', percent: null };
const listeners = new Set<() => void>();

export const phoneBackend = (): PhoneBackend => current;

export function setPhoneBackend(raw: unknown): void {
  const r = raw as { state?: unknown; percent?: unknown; outOfSpace?: unknown; detail?: unknown } | null;
  if (r?.state === 'ready') current = { state: 'ready' };
  else if (r?.state === 'failed') current = { state: 'failed', outOfSpace: r.outOfSpace === true, detail: typeof r.detail === 'string' ? r.detail : '' };
  else if (r?.state === 'starting') current = { state: 'starting', percent: typeof r.percent === 'number' ? r.percent : null };
  else return;
  for (const l of [...listeners]) l();
}

export function onPhoneBackend(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export const usePhoneBackend = (): PhoneBackend => useSyncExternalStore(onPhoneBackend, phoneBackend);

/** The app says it draws this page before its assistant is up (the iPhone app waits for it). */
export const drawsBeforeBackend = (): boolean => phoneOs() === 'android';

/** Nobody has finished setup on this phone (AppWebView.pageUrl), so setup is the first thing drawn. Not for someone
 *  using a computer from it: they go back to that computer. */
export function startsOnSetup(): boolean {
  return typeof location !== 'undefined' && new URLSearchParams(location.search).get('setup') === '1' && !lastComputer();
}
