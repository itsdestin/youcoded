// Version pill tooltip words, a plain function so a test can pin them.
interface PillStatus { current: string; latest: string; update_available: boolean; downloaded?: boolean; managed_by_other_package?: boolean }

export function versionPillTooltip(s: PillStatus): string {
  // An install owned by another package (AUR) cannot be downloaded from the popup: name the
  // real route instead of "click to download".
  if (s.update_available && s.managed_by_other_package) return `Update available: v${s.latest} — update it with your package manager`;
  if (s.update_available && s.downloaded) return `v${s.latest} is downloaded — click to restart and update`;
  if (s.update_available) return `Update available: v${s.latest} — click to download`;
  return `YouCoded v${s.current}`;
}
