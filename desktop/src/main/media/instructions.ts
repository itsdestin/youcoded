// What the model is told about making pictures, sound and video (card 267, design §4 "Instructions").
// Native sessions get MEDIA_DOCTRINE in the system prompt (prompts/shared-doctrine.ts, only when the tools are attached) plus the
// tool descriptions; Claude Code gets the same text through the relay's MCP `instructions` and descriptions (task 5).
//
// WHY the wording leans on "clearly asked": Destin's rule (deck row ask-first) is that paid making is never offered unprompted, and that
// free ways with their pros and cons are suggested first when they fit.
export const MEDIA_DOCTRINE = [
  'Making a picture, sound or video costs the user real money. Use make_picture, make_sound or make_video only when the user clearly asked for a picture, a spoken sound or a video to be made (or edited) and you are sure what they want; never offer paid making on your own.',
  'Before using it, say in a sentence or two which free ways might do the job (a diagram or chart you draw in code, an SVG, an HTML page, a 3D scene in Blender, a stock photo they already have) and what each gives up, then let them choose.',
  'The app asks the user itself with a card that shows the maker and price; do not ask for the approval again in chat. If they decline, or the call comes back "not done", do not retry: tell them in chat and ask what they want instead.',
  'Make one picture, sound or video per call. Never loop to try several versions on your own; ask first. A video is made in the background over a few minutes and shows up in the chat by itself: do not wait for it, and do not start another while it is being made.',
  'A made file is saved in a "Generated Media" folder in the project; the result tells you its folder, name and cost. Name that file by its full path when you mention it.',
].join(' ');

export const MAKE_PICTURE_DESCRIPTION = [
  'Make ONE picture from a text description, or edit a picture the user attached. This costs real money: only use it when the user clearly asked for a picture, and mention free alternatives (code-drawn charts or SVG, an HTML page, Blender) with their pros and cons first when they fit.',
  'The app shows the user a card with the maker, the price and a button to approve; you do not ask again. If the result says the user declined, timed out or the call was "not done", do not retry; tell the user and ask what they want.',
  'prompt: what the picture should show, in plain words. maker: leave out to use the user\'s last choice or the default. aspect: the shape (1:1 square, 16:9 wide, 9:16 tall, 4:3 landscape, 3:4 portrait). edit_image: the path of an attached picture to change instead of starting fresh.',
  'The result looks like "Saved <name>; cost $x; media id m_…" and names the folder it was saved in.',
].join(' ');

export const MAKE_SOUND_DESCRIPTION = [
  'Make ONE spoken sound: a voice reading the text you give it. This costs real money: only use it when the user clearly asked for a spoken or audio version of something, and mention free ways (the app\'s built-in Read aloud on any message, the computer\'s own voice) with their pros and cons first when they fit.',
  'The app shows the user a card with the maker, the price and a button to approve; you do not ask again. If the result says the user declined, timed out or the call was "not done", do not retry; tell the user and ask what they want.',
  'text: exactly what the voice should say, up to 4000 characters; write it as it should be spoken. maker: leave out to use the user\'s last choice or the default (Google). voice: leave out for the maker\'s default; a voice name belongs to one maker, so name a maker with it when you are unsure.',
  'It makes a speech recording, not music or sound effects. The result looks like "Saved <name>; cost $x; media id m_…" and names the folder it was saved in; the sound shows in the chat with a play button by itself.',
].join(' ');

export const MAKE_SOUND_SHORT = 'Make ONE spoken sound from text (costs real money; only when clearly asked). The app asks the user to approve; do not ask again. If declined or "not done", do not retry.';

export const MAKE_VIDEO_DESCRIPTION = [
  'Start making ONE short video from a text description. This costs real money, often a dollar or more: only use it when the user clearly asked for a video, and mention free alternatives with their pros and cons first when they fit.',
  'The app shows the user a card with the maker, the price and a button to approve; you do not ask again. If the result says the user declined, timed out or the call was "not done", do not retry; tell the user and ask what they want.',
  'This call returns at once: the video takes a few minutes, is made in the background and appears in the chat by itself when it is ready, so the user can keep chatting. Do not wait for it, do not poll, and do not start a second one while it is being made. You will not be told when it is done.',
  'prompt: what the video should show and how it moves, in plain words. maker: leave out to use the user\'s last choice or the default. aspect: 16:9 wide or 9:16 tall. duration_sec: the length in seconds; the maker rounds it to a length it allows (4, 6 or 8 for the Veo makers; 3 to 15 for Gemini Omni).',
  'The result says the video was started and gives its "media id m_…"; the file is saved in the project\'s "Generated Media" folder once it is done.',
].join(' ');

export const MAKE_VIDEO_SHORT = 'Start making ONE short video (costs real money; only when clearly asked). The app asks the user to approve; do not ask again. Returns at once; the video appears in the chat by itself minutes later.';

export const MAKE_PICTURE_SHORT = 'Make ONE picture (costs real money; only when clearly asked). The app asks the user to approve; do not ask again. If declined or "not done", do not retry.';
