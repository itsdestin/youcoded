// The templates, components and mistakes agents look at before designing (templates/TemplateScreens.tsx),
// each at computer and phone width.
import type { ScreenEntry } from './types';
import { COMPONENT_NAMES, DONT_NAMES, TEMPLATE_NAMES } from '../templates/names';

/** Opened further before the picture. */
const STEPS: Record<string, ScreenEntry['open']> = {
  'template/one-job-popup-delete': [{ do: 'click', target: { role: 'checkbox', labelStarts: 'I understand' } }],
  'template/dropdown': ['Language'],
  'template/search-list': [{ do: 'click', target: { role: 'button', label: 'Notebook' } }],
  'template/status-chip-popup': ['2 downloads'],
  'component/form-controls': [{ do: 'click', target: { role: 'combobox', label: 'Folder' } }],
  'component/progress-and-hints': [{ do: 'hover', target: { role: 'button', label: 'Delete download' } }],
  'template/small-menu': [{ do: 'click', target: { role: 'button', labelStarts: 'Your status' } }],
};
/** The hint waits before it shows. */
const WAIT: Record<string, number> = { 'component/progress-and-hints': 1200 };
/** The sheets longer than a phone. */
const TALL: Record<string, number> = { 'template/button-rows': 1290, 'template/notice': 1090 };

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
  ...DONT_NAMES.flatMap((n) => both(`dont/${n}`, 'dont')),
];
