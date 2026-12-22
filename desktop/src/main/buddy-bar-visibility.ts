/**
 * The buddy action bar is visible IFF the chat is open: its actions are useless without
 * one, so hover does not reveal it. Holds the fire-only-on-change rule.
 */
export class BarVisibilityTracker {
  private chatOpen = false;
  private visible = false;

  constructor(private readonly onChange: (visible: boolean) => void) {}

  setChatOpen(open: boolean): void {
    this.chatOpen = open;
    const want = this.wantsVisible();
    if (want === this.visible) return;
    this.visible = want;
    this.onChange(want);
  }

  wantsVisible(): boolean {
    return this.chatOpen;
  }

  /** Drop all state without firing onChange — used when the buddy is torn down. */
  reset(): void {
    this.chatOpen = false;
    this.visible = false;
  }
}
