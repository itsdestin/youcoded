// The templates, components and mistakes agents look at before designing (templates/TemplateScreens.tsx),
// each at computer and phone width.
import type { ScreenEntry } from './types';
import { COMPONENT_NAMES, DONT_NAMES, QUESTION_NAMES, TEMPLATE_NAMES } from '../templates/names';

/** Opened further before the picture. */
const STEPS: Record<string, ScreenEntry['open']> = {
  'template/one-job-popup-delete': [{ do: 'click', target: { role: 'checkbox', labelStarts: 'I understand' } }],
  'template/dropdown': ['Language'],
  'template/status-chip-popup': ['2 downloads'],
  'component/form-controls': [{ do: 'click', target: { role: 'combobox', label: 'Folder' } }],
  'component/progress-and-hints': [{ do: 'hover', target: { role: 'button', label: 'Delete download' } }],
  'template/small-menu': [{ do: 'click', target: { role: 'button', labelStarts: 'Your status' } }],
};
/** The hint waits before it shows. */
const WAIT: Record<string, number> = { 'component/progress-and-hints': 1200 };
/** The sheets longer than a phone. */
const TALL: Record<string, number> = { 'template/button-rows': 1290, 'template/notice': 880 };

const both = (name: string, tag: string): ScreenEntry[] => [
  { name, tags: ['design', tag], open: STEPS[name], waitMs: WAIT[name] },
  { name: `${name}#phone`, tags: ['design', tag, 'narrow'], open: STEPS[name], waitMs: WAIT[name], viewport: { width: 390, height: TALL[name] ?? 844 } },
];

export const TEMPLATES: readonly ScreenEntry[] = [
  ...TEMPLATE_NAMES.flatMap((n) => both(`template/${n}`, 'template')).map((e) => (e.name.startsWith('template/side-panel-button')
    ? { ...e, escapeStepsBack: 'the panel is closed: this is the chat, which Escape leaves open' } : e)),
  { name: 'template/settings-group#open', tags: ['design', 'template'], open: ['Missed reminders'] },
  { name: 'template/settings-group#open-phone', tags: ['design', 'template', 'narrow'], open: ['Missed reminders'], viewport: { width: 390, height: 844 } },
  ...COMPONENT_NAMES.flatMap((n) => both(`component/${n}`, 'component')),
  ...QUESTION_NAMES.flatMap((n) => both(`question/${n}`, 'question')).map((e) => (e.name.startsWith('question/status-beside-name')
    ? { ...e, sameAs: { name: e.name.replace('status-beside-name', 'heights-today'), why: 'today’s card, for two questions' } } : e)),
  // The real Marketplace, with the Featured button moved (TemplateScreens reads the switch).
  { name: 'marketplace#featured-button-right', tags: ['design', 'question'], params: { featuredButton: 'right' } },
  { name: 'marketplace#featured-button-right-phone', tags: ['design', 'question', 'narrow'], params: { featuredButton: 'right' }, viewport: { width: 390, height: 844 } },
  { name: 'marketplace#featured-button-left-phone', tags: ['design', 'question', 'narrow'], viewport: { width: 390, height: 844 } },
  ...DONT_NAMES.flatMap((n) => both(`dont/${n}`, 'dont')),
];
