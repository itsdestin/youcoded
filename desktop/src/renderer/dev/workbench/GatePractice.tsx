// The screens a phone shows before the app (`shoot dev/gate#…`). The workbench renders <App/> directly,
// so this mounts the real <RemoteGate> over a pretend connection, in the photo-only build (index.tsx).
import { useEffect, useState } from 'react';
import { RemoteGate, type RemoteGateShim } from '../../remote-gate';
import { rememberLastComputer, forgetLastComputer } from '../../last-computer';
import { useScreenOpen, ScreenMark } from '../../shoot-mode';

type Gate = 'connecting' | 'tailscale-off' | 'unreachable' | 'tab' | 'login';

function fakeShim(gate: Gate): RemoteGateShim {
  return {
    installShim() {},
    async connect() { return 'android-local'; },
    // The phone's own runtime connects at once; the Android gate waits for that before trying its computer.
    onConnectionStateChange(cb) { if (gate !== 'tab' && gate !== 'login') setTimeout(() => cb('connected' as never), 0); },
    retryLocalBridge() {},
    retryLocalBridgeNow() {},
    startSavedKeySignIn() { return false; },
    retrySavedKeyNow() {},
    stopSavedKeySignIn() {},
    // The browser page: the computer closed this connection because another tab signed in.
    onCredentialRefused(cb) { if (gate === 'tab') setTimeout(() => cb('replaced'), 0); },
    // 'connecting' never finishes; 'unreachable' fails at once every time, so the picture shows the
    // resting card and never a retry in flight.
    connectToHost() {
      if (gate === 'unreachable') return Promise.reject(new Error('no route to host'));
      return new Promise<void>(() => {});
    },
    async disconnectFromHost() {},
  };
}

export default function GatePractice() {
  const [gate, setGate] = useState<Gate | null>(null);
  useScreenOpen('dev/gate', () => {
    const g = new URLSearchParams(location.search).get('gate');
    const next = (g === 'tailscale-off' || g === 'unreachable' || g === 'tab' || g === 'login' ? g : 'connecting') as Gate;
    // The saved computer the Android gate goes back to, and the list that holds its name.
    if (next !== 'tab' && next !== 'login') {
      rememberLastComputer('home-pc.example.invalid', 7842);
      try {
        (window as any).claude.android = { tailscaleStatus: async () => ({ on: next !== 'tailscale-off' }), getPairedDevices: async () => ({ devices: [{ name: 'Home PC', host: 'home-pc.example.invalid', port: 7842, password: 'practice' }] }) };
      } catch { /* the gate then finds no saved computer and the picture fails its mark check, loudly */ }
    }
    setGate(next);
  });
  useEffect(() => {
    if (!gate) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setGate(null); } };
    window.addEventListener('keydown', onKey, true);
    return () => { window.removeEventListener('keydown', onKey, true); forgetLastComputer(); };
  }, [gate]);
  const [shim, setShim] = useState<RemoteGateShim | null>(null);
  useEffect(() => { setShim(gate ? fakeShim(gate) : null); }, [gate]);
  if (!gate || !shim) return null;
  return (
    <div className="fixed inset-0 bg-panel text-fg" style={{ zIndex: 100000 }} role="dialog" aria-label="Phone start-up screen">
      <ScreenMark name="dev/gate" />
      <RemoteGate isAndroid={gate !== 'tab' && gate !== 'login'} loadShim={async () => shim} renderApp={() => null} />
    </div>
  );
}
