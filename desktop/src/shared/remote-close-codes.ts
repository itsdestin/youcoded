// Close codes the computer's socket host sends a phone.
//
// A newer connection from the same device replaced this one. The page must NOT reconnect: in a browser that means another
// tab with the same key took over, and they would swap forever.
export const CLOSE_REPLACED = 4011;

// Signed out after going unused. Final like an unpair: the page forgets its key, asks for the password and says why.
export const CLOSE_DEVICE_EXPIRED = 4006;
/** The ONE number behind the sign-out and every sentence that mentions it (store, close reason, both screens). */
export const DEVICE_EXPIRY_DAYS = 90;
