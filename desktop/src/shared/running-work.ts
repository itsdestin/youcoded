// What a Claude Code conversation has running in the background now. The computer keeps one list from Claude Code's own
// messages (main/running-work-tracker.ts) and publishes it as a `session:live running-work` fact: the cards on screen
// cannot say, since a long chat loads only its recent part. Types only.

export interface RunningWorkItem {
  /** Claude Code's task id — the same id a card's launch receipt and end notice carry. */
  id: string;
  kind: 'agent' | 'command' | 'watcher' | 'workflow';
  /** The call's own description, when known. */
  label?: string;
  agentType?: string;
  command?: string;
  /** When this run began, by the computer's clock. Absent = not seen starting, so no elapsed time may be shown. */
  startedAt?: number;
  /** A helper that ended its turn while something it started is still running; it picks up again when that ends. */
  waiting?: true;
  /** The helper that started this. Absent = the conversation itself, or not known. */
  ownerAgentId?: string;
  /** The call that launched it (a workflow's progress is kept by that id, not by the task id). */
  toolUseId?: string;
}

export interface RunningWork {
  items: RunningWorkItem[];
  /** True when Claude Code's full list was read and a few seconds have passed: anything NOT in `items` is over.
   *  False = `items` are running, but absence proves nothing yet (an end notice may still be on its way). */
  settled: boolean;
  /** With `settled`: when the list was read (the computer's clock). Work begun after it is not disproved by being absent. */
  asOf?: number;
}
