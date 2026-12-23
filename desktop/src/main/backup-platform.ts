// The phone runs this backend in a bundled Linux (`process.platform` is "linux"), with no rclone or gh.
// Only headless-boot.ts sets the flag; never derive it from the environment, or a wrong guess
// would switch a computer's backups off.
let onPhone = false;

/** Called once by headless-boot.ts (the phone's backend). Never call from the desktop's main.ts. */
export function setRunningOnPhone(value: boolean): void {
  onPhone = value;
}

/** True only inside the phone's own backend. */
export function isRunningOnPhone(): boolean {
  return onPhone;
}
