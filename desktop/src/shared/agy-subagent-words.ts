// Said on an Antigravity sub-agent's card when this computer got no reports about it. Shared: the main process says it when the turn ends,
// the window when it reopens a chat whose app died before that.
export const AGY_UNHEARD = 'Its steps and results are not shown here.';
// Said on a step, and on its sub-agent's card, when Antigravity gave up waiting for an answer to its approval (agy 1.6.0: after 60 s).
// WHY the same words as Claude Code's own time-out card ("No answer came in time, …"): one event, one sentence, whichever assistant.
export const AGY_NO_ANSWER = 'Not run: no answer came in time.';
// Said on a step the person said No to, and on a sub-agent's card when that was all it asked for. WHY on the step too: Antigravity's own
// text for it is a note to its model ("permission check failed … Do not attempt to circumvent …"), not words for the person.
export const AGY_SAID_NO = 'Not run: you said No.';
