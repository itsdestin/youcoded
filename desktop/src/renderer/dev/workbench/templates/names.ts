// The picture names of the templates, components and mistakes. A list of its own so the screen list can read
// it without loading what it draws. Guard: tests/component-and-template-list.test.ts.
export const TEMPLATE_NAMES = [
  'one-job-popup', 'one-job-popup-delete', 'notice', 'button-rows', 'settings-group',
  'multi-group-popup', 'detail-page', 'card-grid', 'small-menu', 'dropdown', 'quick-picker',
  'first-time', 'nothing-picked', 'loading', 'screen-error', 'empty-list', 'chips-pills-tags',
  'side-panel', 'side-panel-button', 'status-chip-popup', 'full-screen',
];
export const COMPONENT_NAMES = ['failed-action', 'failed-action-download', 'form-controls', 'progress-and-hints'];
export const DONT_NAMES = [
  'one-job-popup', 'notice', 'failed-action', 'button-rows', 'settings-group', 'multi-group-popup', 'detail-page',
  'card-grid', 'menus-and-lists', 'empty-loading-error', 'chips-pills-tags', 'side-panel-and-full-screen',
];
/** Two ways to draw one thing, for a choice still open (../questions/). */
export const QUESTION_NAMES = [
  'heights-today', 'heights-same', 'notice-button-right', 'notice-button-full', 'empty-list-line', 'empty-list-card',
  'outlines-today', 'outlines-visible', 'status-beside-name', 'status-far-right',
];
