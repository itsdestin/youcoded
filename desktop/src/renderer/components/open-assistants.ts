// The way to Assistant settings → Your assistants from outside Settings; App (and the buddy window) listen.
export const OPEN_ASSISTANTS_EVENT = 'youcoded:open-assistants';

// Held, not sent with the event: the page that opens the form mounts after the event has gone.
let editRequest: string | null = null;
export function requestAssistantEdit(name: string): void { editRequest = name; }
export function takeAssistantEditRequest(): string | null {
  const name = editRequest;
  editRequest = null;
  return name;
}
