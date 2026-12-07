// The joining device's camera: reads the QR code another device shows under "Add a device".
//
// WHY it tells its parent "unavailable" instead of drawing an error: a computer with no camera (or a browser engine that cannot read QR
// codes) is the normal case design C-3 covers: it opens on the typing screen. Nothing is claimed about WHY it cannot scan.
// WHY the platform's own BarcodeDetector and no QR library: no dependency was approved for reading codes; where the engine lacks the
// detector this simply falls back to typing.
import { useEffect, useRef } from 'react';
import { isWorkbenchMode } from '../../workbench-mode';
import { hasAndroidHost, invokeAndroidHost } from '../../android-local-bridge';
import { W } from './mesh-words';

type Detector = { detect(src: HTMLVideoElement): Promise<Array<{ rawValue: string }>> };
type DetectorCtor = new (o: { formats: string[] }) => Detector;

/** Can this window even try to scan? (Checked before the camera is asked for, so no permission prompt appears for nothing.) */
/** WHY: a still picture cannot show a live camera, so the workbench (never the real app: isWorkbenchMode folds to false there) can be told `?camera=fake` to draw a stand-in frame. */
const standIn = (): boolean => isWorkbenchMode() && new URLSearchParams(location.search).get('camera') === 'fake';
export function canScan(): boolean {
  if (standIn()) return true;
  // WHY the phone is "can scan" without looking for BarcodeDetector or getUserMedia: on the phone the camera is read by the app's own native scanner
  // (see CameraScan below), so the page's engine need not support either. Only the phone's own page has the host object; a browser never does.
  if (hasAndroidHost()) return true;
  return typeof window !== 'undefined' && 'BarcodeDetector' in window && !!navigator.mediaDevices?.getUserMedia;
}

export function CameraScan({ onCode, onUnavailable }: { onCode: (raw: string) => void; onUnavailable: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const cb = useRef({ onCode, onUnavailable });
  cb.current = { onCode, onUnavailable };
  useEffect(() => {
    if (standIn()) return;
    // WHY the phone's native scanner and not the page's own camera (2026-12-07): the phone's web view refuses camera access to a page (it has no
    // permission handler), so getUserMedia would fail silently every time and "Join" would always fall to typing. The app already ships a CameraX +
    // ML Kit scanner (QrScannerOverlay) that asks for the CAMERA permission itself; we ask it for a scan of kind 'mesh-device' (it then accepts only
    // youcoded-pair: codes). The text that comes back is untrusted: the parent runs it through codeFromScan and the same join() as a typed code.
    // No new web-view permission is granted, so nothing a browser or another frame loads gains camera access.
    if (hasAndroidHost()) {
      let gone = false;
      invokeAndroidHost('android:scan-qr', { kind: 'mesh-device' }).then(
        (r) => {
          if (gone) return;
          const url = typeof r?.url === 'string' ? r.url : '';
          // null / empty = the person closed the scanner, or the camera was refused: land on the typing screen.
          if (url) cb.current.onCode(url); else cb.current.onUnavailable();
        },
        () => { if (!gone) cb.current.onUnavailable(); /* the phone did not answer: type instead */ },
      );
      return () => { gone = true; };
    }
    if (!canScan()) { cb.current.onUnavailable(); return; }
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    let stopped = false;
    const Ctor = (window as unknown as { BarcodeDetector: DetectorCtor }).BarcodeDetector;
    const detector = new Ctor({ formats: ['qr_code'] });
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }).then((s) => {
      if (stopped) { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s;
      if (video.current) { video.current.srcObject = s; void video.current.play().catch(() => cb.current.onUnavailable() /* the picture could not start: type instead */); }
      // WHY 4 looks a second and not every frame: reading a QR code is not urgent and this keeps the page idle between looks.
      timer = setInterval(() => {
        if (!video.current || video.current.readyState < 2) return;
        void detector.detect(video.current).then((r) => { if (r[0]?.rawValue && !stopped) cb.current.onCode(r[0].rawValue); }, () => undefined /* benign: one frame could not be read; the next look tries again */);
      }, 250);
    }, () => { if (!stopped) cb.current.onUnavailable(); /* no camera, or the person said no: typing screen */ });
    return () => { stopped = true; if (timer) clearInterval(timer); stream?.getTracks().forEach((t) => t.stop()); };
  }, []);
  // WHY solid black, not bg-black/80: the repo's scrim rule forbids a hand-rolled see-through black, and this is a camera frame (the video letterboxes in black anyway), not a scrim over content.
  if (standIn()) return <div className="aspect-4/3 rounded-lg bg-black flex items-center justify-center border border-edge-dim"><div className="w-28 h-28 rounded-lg border-2 border-white/70" /></div>;
  // WHY a words-only frame on the phone: the native scanner covers the whole screen while it is open; this is only what sits underneath it.
  if (hasAndroidHost()) return <div className="aspect-4/3 rounded-lg bg-black flex items-center justify-center border border-edge-dim text-sm text-fg-muted">{W.joinWaitingCamera}</div>;
  return (
    <div className="aspect-4/3 rounded-lg bg-black flex items-center justify-center border border-edge-dim overflow-hidden">
      <video ref={video} className="w-full h-full object-cover" muted playsInline aria-label="Camera" />
    </div>
  );
}

/** What a scanned or pasted string holds: the code itself (the QR carries `youcoded-pair:` in front). */
export function codeFromScan(raw: string): string {
  return raw.replace(/^\s*youcoded-pair:/i, '').trim();
}
