// Its own tiny module so remote-shim.ts (lean, for the Android bundle) can import it without the backend contract.
/** Set on a phone-side table reply when the handler THREW with no softer answer (`remoteOnError`). The phone rejects
 *  such a reply (remote-shim `responseOutcome`), so a caller never gets a failure object where the type promises data. */
export const TABLE_ERROR_FLAG = 'tableHandlerFailed' as const;
