// Requests that open the new-chat dialog with words waiting, unsent. An event: the listener is in App, far from the drawer and the detail page.
import type { SkillEntry } from '../../../shared/types';

const ask = (title: string, initialInput: string) => {
  window.dispatchEvent(new CustomEvent('youcoded:ask-in-new-session', {
    detail: { title, subtitle: 'Pick which model to ask. Your request waits in the message box until you send it.', initialInput, leaveScreen: true },
  }));
};

export const askToMakeSkill = () => ask('Make your own', 'Help me make a skill of my own. Ask me what it should do, then create it so it shows in my skills list.');

export const askToChangeSkill = (skill: Pick<SkillEntry, 'displayName' | 'skillDir'>) =>
  ask('Change your skill', `I want to change my skill "${skill.displayName}"${skill.skillDir ? ` (in ${skill.skillDir})` : ''}. Read it, then ask me what should be different.`);
