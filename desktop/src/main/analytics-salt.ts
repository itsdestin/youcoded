// Static salt for HMAC-SHA256 over the device's machine_id + platform; in the source by design.
// Android runs this same file (no Kotlin copy). Changing the value re-hashes every device and
// fragments all device-counted metrics: do not rotate without intent.
export const ANALYTICS_SALT = "9c545b748dacdc18cfe105a196274266048fd9c2f7e1b16be8f9904ece654b9a";
