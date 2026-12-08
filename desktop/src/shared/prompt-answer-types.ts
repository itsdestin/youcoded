// prompt-answer-types.ts — the one call a window (or a paired device watching a chat) uses to answer a question card, a plan menu or an AskUserQuestion on the
// device that RUNS the chat (Destin, watching deck W-13: full parity). The words are shared by the renderer (what it sends), the mesh policy (the closed list it
// accepts) and the host (what it does). Nothing here is a keystroke: the running device decides the keystrokes from ITS OWN card.
type PlanAnswerWire =
  | { kind: 'choice'; number: number; label: string }
  | { kind: 'feedback'; text: string }
  | { kind: 'reject' };

/** What a person picked on a card. The ids name the specific card instance, so a stale answer can never land on a later question. */
export type PromptAnswerRequest =
  /** A button of a question Claude Code asks in its terminal (usage limit, trust folder, ...): the card's id, which button (its place and its words, both checked). */
  | { kind: 'card'; promptId: string; /** the running device's token for this showing of the card; without it (or with a different one) the answer is refused */ instance?: string; /** the button's place, when the screen knows it; the words alone pick it when only one button has them */ index?: number; label: string }
  /** Claude Code's plan menu. `requestId` is the plan ask's id; `signature` is the option set the card showed (the driver refuses if the screen no longer shows it). */
  | { kind: 'plan'; requestId: string; signature: string; answer: PlanAnswerWire }
  /** A question the assistant asked (AskUserQuestion), Claude Code's or the assistant's own. `answers` is by question wording; the questions themselves come from the running device's own ask. */
  | { kind: 'question'; requestId: string; reply: { kind: 'deny' } | { kind: 'answers'; answers: Record<string, string>; notes?: Record<string, string>; orderedAnswers?: Array<{ answer: string; note?: string }> } };

export type PromptRefusal = 'already-answered' | 'menu-changed' | 'menu-gone' | 'not-taken' | 'busy' | 'text-mismatch' | 'draft-in-terminal' | 'bad-choice' | 'unreachable';
export type PromptAnswerResult = { status: 'done' } | { status: 'refused'; reason: PromptRefusal; message: string };

/** The words for each refusal (the running device's own driver gives the reason; the person sees one of these). */
export const PROMPT_REFUSAL_COPY: Record<PromptRefusal, string> = {
  'already-answered': 'This question was already answered, so nothing was sent.',
  'menu-changed': "Claude Code's options changed before that went through, so nothing was sent.",
  'menu-gone': 'This question is no longer waiting, so nothing was sent.',
  'not-taken': "Claude Code didn't react to that in time. Check where it stands on the device running this chat.",
  busy: 'Another device is answering this right now, so nothing was sent.',
  'text-mismatch': "Your words did not show up as typed, so they were not submitted.",
  'draft-in-terminal': 'Something is already typed into the terminal on the device running this chat, so nothing was sent.',
  'bad-choice': 'That is not one of the choices on this question, so nothing was sent.',
  unreachable: "The device running this chat could not be reached, so nothing was sent.",
};
