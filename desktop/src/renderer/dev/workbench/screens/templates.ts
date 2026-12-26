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
const TALL: Record<string, number> = { 'template/button-rows': 1290, 'template/notice': 960, 'question/notice-tinted': 1080, 'question/notice-details-button': 1080, 'question/notice-plain-card': 1080 };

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
  ...QUESTION_NAMES.flatMap((n) => (n.startsWith('phone-')
    ? [{ name: `question/${n}`, tags: ['design', 'question', 'narrow'], viewport: { width: 390, height: 844 } }] : both(`question/${n}`, 'question')))
    .map((e) => (e.name === 'question/phone-title-left' ? { ...e, sameAs: { name: 'template/side-panel#phone', why: 'the template, beside the other choice' } } : e)),
  // The real Marketplace with another Featured banner (TemplateScreens reads the switch).
  ...['whole-banner', 'title-line', 'side-card', 'three-cards'].flatMap((look): ScreenEntry[] => [
    { name: `marketplace#featured-${look}`, tags: ['design', 'question'], params: { featuredBanner: look } },
    { name: `marketplace#featured-${look}-phone`, tags: ['design', 'question', 'narrow'], params: { featuredBanner: look }, viewport: { width: 390, height: 844 } },
  ]),
  ...DONT_NAMES.flatMap((n) => both(`dont/${n}`, 'dont')),
];
