// device-noun.ts — what to call the device this backend runs on, in sentences a person reads.
// Android runs this backend on the phone, so headless-boot.ts calls markBackendAsPhone() and
// messages say "phone". The renderer has its own deviceNoun().
let onPhone = false;

export function markBackendAsPhone(): void {
  onPhone = true;
}

export function backendDeviceNoun(): 'phone' | 'computer' {
  return onPhone ? 'phone' : 'computer';
}
