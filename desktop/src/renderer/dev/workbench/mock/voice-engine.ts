import { type VoiceEvent, type VoiceReadiness, splitAtLastSentenceEnd } from '../../../../shared/voice-types';

// Workbench fake: window.claude.voice.

const VOICE_SCRIPT = "Can you look at the budget spreadsheet I sent yesterday? Row 14 is wrong: it says $2,300 but Sarah's invoice was $2,030. Fix it and draft a short reply to her.".split(' ');

/** A self-contained fake; exported so the compare view can give each composer its own instance. */
export function createVoiceMock(initial: string | null, opts: { loopReset?: boolean; holdAt?: number } = {}): NonNullable<Window['claude']['voice']> {
  const engine = 'Parakeet';
  let readiness: VoiceReadiness =
    initial === 'needs-download' ? { state: 'needs-download', engine, sizeMb: 639 }
    : initial === 'downloading' ? { state: 'downloading', engine, sizeMb: 639, percent: 42 }
    : initial === 'unavailable' ? { state: 'unavailable', reason: 'No microphone was found on this computer.' }
    : { state: 'ready', engine };
  const subs = new Set<(e: VoiceEvent) => void>();
  const emit = (e: VoiceEvent) => subs.forEach((cb) => cb(e));
  let timers: number[] = [];
  let words = 0;
  // `stop` must emit exactly ONE `final`: the script auto-stops, so a longer hold would otherwise paste twice.
  let listening = false;
  const later = (fn: () => void, ms: number) => { timers.push(window.setTimeout(fn, ms)); };
  const clear = () => { timers.forEach((t) => window.clearTimeout(t)); timers = []; };
  const finish = () => {
    if (!listening) return;
    listening = false;
    clear();
    // loopReset (compare panes restart on a loop): an empty final keeps the box from filling.
    const text = opts.loopReset ? '' : VOICE_SCRIPT.slice(0, words).join(' ');
    words = 0;
    emit({ type: 'level', value: 0 });
    emit({ type: 'final', text });
  };
  return {
    status: async () => readiness,
    download: async () => {
      let pct = readiness.state === 'downloading' ? readiness.percent : 0;
      const tick = () => {
        pct = Math.min(100, pct + 3);
        // The real download ends in a minute-long unpack, so the fake shows that "Almost ready…" state too.
        readiness = pct < 100
          ? { state: 'downloading', engine, sizeMb: 639, percent: pct }
          : { state: 'unpacking', engine };
        emit({ type: 'readiness', readiness });
        if (pct < 100) later(tick, 90);
        else later(() => { readiness = { state: 'ready', engine }; emit({ type: 'readiness', readiness }); }, 1400);
      };
      tick();
    },
    cancelDownload: async () => {
      clear();
      readiness = { state: 'needs-download', engine, sizeMb: 639 };
      emit({ type: 'readiness', readiness });
    },
    start: async () => {
      clear();
      words = 0;
      listening = true;
      const level = () => { emit({ type: 'level', value: 0.2 + Math.random() * 0.7 }); later(level, 90); };
      later(level, 60);
      const step = () => {
        words += 1;
        // The shared rule: solid up to the last sentence end, grey after.
        const { committed, tail } = splitAtLastSentenceEnd(VOICE_SCRIPT.slice(0, words).join(' '));
        emit({ type: 'partial', committed, tail });
        // The composer's watchdog arms when these stop, as with the real host.
        emit({ type: 'heartbeat' });
        // The silence stop: two quiet seconds after the script.
        if (opts.holdAt && words >= opts.holdAt) return;   // held for a picture: still listening, no more words
        if (words < VOICE_SCRIPT.length) later(step, 300 + Math.random() * 160); else later(finish, 2000);
      };
      later(step, 450);
    },
    stop: async () => { finish(); },
    // Cancel emits NOTHING: an empty `final` means "heard nothing" and would clear the grey words.
    cancel: async () => { clear(); words = 0; listening = false; },
    // Desktop-only members: without them the composer takes the Android path. sendAudio discards.
    sendAudio: (_chunk: ArrayBuffer, _rms: number) => {},
    micAccess: async () => 'granted' as const,
    onEvent: (cb) => { subs.add(cb); return () => { subs.delete(cb); }; },
  };
}
