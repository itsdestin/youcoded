// The templates, components and mistakes agents look at before designing (templates/TemplateScreens.tsx),
// each at computer and phone width.
import type { ScreenEntry } from './types';
import { COMPONENT_NAMES, DONT_NAMES, TEMPLATE_NAMES } from '../templates/names';

/** Opened further before the picture. */
const STEPS: Record<string, ScreenEntry['open']> = {
  'template/one-job-popup-delete': [{ do: 'click', target: { role: 'checkbox', labelStarts: 'I understand' } }],
  'template/dropdown': ['Language'],
  'template/small-menu': [{ do: 'click', target: { role: 'button', labelStarts: 'Your status' } }],
};
/** The sheet longer than a phone. */
const TALL: Record<string, number> = { 'template/button-rows': 1240 };

const both = (name: string, tag: string): ScreenEntry[] => [
  { name, tags: ['design', tag], open: STEPS[name] },
  { name: `${name}#phone`, tags: ['design', tag, 'narrow'], open: STEPS[name], viewport: { width: 390, height: TALL[name] ?? 844 } },
];

export const TEMPLATES: readonly ScreenEntry[] = [
  ...TEMPLATE_NAMES.flatMap((n) => both(`template/${n}`, 'template')),
  { name: 'template/settings-group#open', tags: ['design', 'template'], open: ['Missed reminders'] },
  { name: 'template/settings-group#open-phone', tags: ['design', 'template', 'narrow'], open: ['Missed reminders'], viewport: { width: 390, height: 844 } },
  ...COMPONENT_NAMES.flatMap((n) => both(`component/${n}`, 'component')),
  ...DONT_NAMES.flatMap((n) => both(`dont/${n}`, 'dont')),
];
