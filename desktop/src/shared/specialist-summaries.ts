// What Settings says about each built-in specialist. Their `description` (builtins.ts) is written for the
// assistant deciding whom to hire, so it is not shown to a person.
export const BUILTIN_SPECIALIST_SUMMARIES = {
  explorer: 'Looks through many files and reports what it found. Changes nothing.',
  researcher: 'Looks things up on the web and reports with its sources. Changes nothing.',
  reviewer: 'Gives a change a second look and lists the problems it finds. Changes nothing and runs no tests.',
  worker: 'Makes one clearly described change and tests it. It edits files and runs commands.',
} as const;
