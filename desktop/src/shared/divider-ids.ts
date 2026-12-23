// The id of a "Conversation cleared" divider, built in ONE place: the id is what makes a clear draw exactly once
// (live record and history page), so main, the translator and the tests all call this.
export const clearDividerId = (id: string): string => `clear-${id}`;
