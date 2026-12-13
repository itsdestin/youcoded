// What the model is told about making pictures, sound and video (card 267, design §4 "Instructions").
// Native sessions get MEDIA_DOCTRINE in the system prompt (prompts/shared-doctrine.ts, only when the tools are attached) plus the
// tool descriptions; Claude Code gets the same text through the relay's MCP `instructions` and descriptions (task 5).
//
// WHY the wording leans on "clearly asked": Destin's rule (deck row ask-first) is that paid making is never offered unprompted, and that
// free ways with their pros and cons are suggested first when they fit.
export const MEDIA_DOCTRINE = [
  'Making a picture, sound or video costs the user real money. Use make_picture only when the user clearly asked for a picture to be made (or edited) and you are sure what they want; never offer paid making on your own.',
  'Before using it, say in a sentence or two which free ways might do the job (a diagram or chart you draw in code, an SVG, an HTML page, a 3D scene in Blender, a stock photo they already have) and what each gives up, then let them choose.',
  'The app asks the user itself with a card that shows the maker and price; do not ask for the approval again in chat. If they decline, or the call comes back "not done", do not retry: tell them in chat and ask what they want instead.',
  'Make one picture per call. Never loop to try several versions on your own; ask first.',
  'A made file is saved in a "Generated Media" folder in the project; the result tells you its folder, name and cost. Name that file by its full path when you mention it.',
].join(' ');

export const MAKE_PICTURE_DESCRIPTION = [
  'Make ONE picture from a text description, or edit a picture the user attached. This costs real money: only use it when the user clearly asked for a picture, and mention free alternatives (code-drawn charts or SVG, an HTML page, Blender) with their pros and cons first when they fit.',
  'The app shows the user a card with the maker, the price and a button to approve; you do not ask again. If the result says the user declined, timed out or the call was "not done", do not retry; tell the user and ask what they want.',
  'prompt: what the picture should show, in plain words. maker: leave out to use the user\'s last choice or the default. aspect: the shape (1:1 square, 16:9 wide, 9:16 tall, 4:3 landscape, 3:4 portrait). edit_image: the path of an attached picture to change instead of starting fresh.',
  'The result looks like "Saved <name>; cost $x; media id m_…" and names the folder it was saved in.',
].join(' ');

export const MAKE_PICTURE_SHORT = 'Make ONE picture (costs real money; only when clearly asked). The app asks the user to approve; do not ask again. If declined or "not done", do not retry.';
