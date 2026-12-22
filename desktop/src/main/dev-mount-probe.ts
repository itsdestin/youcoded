/**
 * The expression `wireDevLoadRecovery`'s blank-mount watchdog runs in the page: "React committed"
 * means the boot skeleton is gone. A separate module so a test can run it against index.html.
 */
/**
 * Not `#root.childElementCount`: `#boot` sits inside `#root` (unmounted reads as mounted), and a
 * window committing an empty tree (buddy) has no children and would reload forever.
 * `#root` is required so a document that never loaded index.html fails.
 */
export const MOUNT_PROBE_JS =
  '(() => !!document.getElementById("root") && !document.getElementById("boot"))()';
