// Tells the Android app the page shows something real: MainActivity keeps its loading screen until `__ycBootReady`.
export function markBootReady(): void {
  (window as unknown as { __ycBootReady?: boolean }).__ycBootReady = true;
}
