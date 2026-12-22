// Computer alerts (Settings → Notifications): what the two switches hold and what "Send a test" answers.

export interface AlertPrefs {
  /** A chat finished replying (or the assistant sent a notification of its own). */
  replyFinished: boolean;
  /** A chat is halted on the person: an approval, a question, a password. */
  waiting: boolean;
}

export interface AlertSettings extends AlertPrefs {
  /** False when this computer has nothing that can show an alert. */
  supported: boolean;
  /** The operating system's own words for why the last alert did not show; absent when none failed. */
  failure?: string;
}

export interface AlertTestResult { ok: boolean; error?: string }
