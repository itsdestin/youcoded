// Ways to draw one thing, for choices still open. Photo-only; never copied. `shoot 'question/*'`.
import type { ReactNode } from 'react';
import { ScreenMark } from '../../../shoot-mode';
import { NoteIcon } from '../../../components/Icons';
import { FolderIcon } from '../../../components/project-view/icons';
import { ChatFrame, PopupSurface, Sheet } from '../templates/frames';
import { FullScreen } from '../templates/full-screen';
import { RemindersPanel } from '../templates/side-panel';
import type { Project } from '../templates/chips-pills-tags';
import { NoticeLooks, type NoticeLook } from './notices';
import { LabelCards, type LabelLook } from './card-labels';
import { EmptyListLook, type EmptyLook } from './empty-lists';
import { BoxErrorForm, type BoxErrorLook } from './text-box-errors';

type Scene = (close: () => void, name: string) => ReactNode;
const noop = () => {};

const notice = (look: NoticeLook): Scene => (close, name) => <Sheet screen={name} onClose={close}><NoticeLooks look={look} /></Sheet>;
const boxError = (look: BoxErrorLook): Scene => (close, name) => <Sheet screen={name} onClose={close}><PopupSurface><BoxErrorForm look={look} /></PopupSurface></Sheet>;
const empty = (look: EmptyLook): Scene => (close, name) => (
  <FullScreen active="pages" title="Notes" icon={<NoteIcon />} onBack={close} onSettings={noop}><ScreenMark name={name} /><EmptyListLook look={look} /></FullScreen>
);

const PROJECTS: Project[] = [
  { name: 'Kitchen plans', status: 'Synced', tone: 'ok', facts: ['9 files', '4 chats', 'Changed today'], tags: [{ label: 'home', color: 'tag-green' }, { label: 'urgent', color: 'tag-red' }] },
  { name: 'Garden', status: 'Sync problem', tone: 'danger', facts: ['212 files', '31 chats', 'Changed yesterday', 'Shared with Theo'], tags: [{ label: 'home', color: 'tag-green' }] },
  { name: 'House photos', status: 'Folder missing', tone: 'warning', facts: ['814 files', '2 chats'], tags: [{ label: 'home', color: 'tag-green' }, { label: 'family', color: 'tag-purple' }] },
  { name: 'Thesis', status: 'Not synced', tone: 'neutral', facts: ['96 files', '12 chats', 'Changed on Monday'], tags: [{ label: 'school', color: 'tag-blue' }] },
];
const labels = (look: LabelLook): Scene => (close, name) => (
  <FullScreen active="projects" title="Projects" icon={<FolderIcon size={16} />} onBack={close} onSettings={noop}><ScreenMark name={name} /><LabelCards look={look} projects={PROJECTS} /></FullScreen>
);

/** On a phone only. The × leaves the row's flow, so the name is centered in the whole width. */
const TITLE_CENTERED = '.dialog-header { position: relative; justify-content: center; } .dialog-header > :last-child { position: absolute; right: 0.75rem; }';
const phoneTitle = (centered: boolean): Scene => (close, name) => (
  <>{centered && <style>{TITLE_CENTERED}</style>}<ChatFrame screen={name} panel={<RemindersPanel onAdd={noop} onOpen={noop} onClose={close} />} /></>
);

export const QUESTION_SCENES: Record<string, Scene> = {
  'question/notice-tinted': notice('tinted'),
  'question/notice-details-button': notice('details-button'),
  'question/notice-plain-card': notice('plain-card'),
  'question/labels-gray-facts': labels('gray-facts'),
  'question/labels-one-style': labels('one-style'),
  'question/labels-status-only': labels('status-only'),
  'question/labels-two-lines': labels('two-lines'),
  'question/empty-row': empty('row'),
  'question/empty-icon-row': empty('icon-row'),
  'question/empty-heading-button': empty('heading-button'),
  'question/empty-centered': empty('centered'),
  'question/box-error-under': boxError('under'),
  'question/box-error-joined': boxError('joined'),
  'question/box-error-inside': boxError('inside'),
  'question/phone-title-left': phoneTitle(false),
  'question/phone-title-centered': phoneTitle(true),
};
