// The WHOLE list of channels a phone may call (fixtures/phone-open-channels.json), so a widening in any
// family is noticed. A new line there is a new thing a phone can do: Destin's decision.
import { describe, it, expect } from 'vitest';
import { CHANNEL_TABLE } from '../src/main/ipc/channel-table';
import fixture from './fixtures/phone-open-channels.json';

const phoneOpen = (d: (typeof CHANNEL_TABLE)[number]) => !d.desktopOnly && d.remoteAllowed !== false;

/** Channels approved for phones: browse the marketplace, featured and updates, and the rest below. */
const OPENED_IN_R6_1 = [
  'theme-marketplace:list', 'theme-marketplace:detail',                       // 1 browse the theme marketplace
  'skills:get-featured', 'marketplace:get-packages',                           // 2 featured and update-available skills
  'marketplace:thumb', 'marketplace:thumb:get', 'marketplace:comment', 'marketplace:theme:like', // 3 vote, comment
  'session:set-flag',                                                          // 4 session flags
  'native:clear', 'native:invoke-skill',                                       // 8 clear a session, run a skill command
];

/** Approved second set. resolve-publish-state comes WITH publish: without the Publish sheet's state a
*  phone could send a second pull request. */
const OPENED_IN_R6_3 = [
  'skills:update',                                                              // the Update button
  'theme-marketplace:install', 'theme-marketplace:uninstall', 'theme-marketplace:update', // theme install, remove, update
  'theme-marketplace:publish', 'theme-marketplace:resolve-publish-state',      // theme publish (and the state read its sheet needs)
  'marketplace:install', 'marketplace:report-item',                                                        // install count, Report button
];

describe('the complete list of what a phone may call', () => {
  const live = CHANNEL_TABLE.filter(phoneOpen).map((d) => d.name).sort();

  it('is exactly the pinned list: nothing else opened, nothing closed', () => {
    expect(live).toEqual([...fixture.open].sort());
    expect(new Set(live).size).toBe(live.length);
  });

  it('includes every channel opened on request, and none of the neighbours that were not approved', () => {
    // Both recovery choices are approved for paired phones and remote browsers.
    for (const name of [...OPENED_IN_R6_1, ...OPENED_IN_R6_3, 'native:startup-action', 'browser:answer', 'settings:repair-notice']) expect(live, name).toContain(name);
    const stillRefused = [
      'theme-marketplace:refresh-registry', 'theme-marketplace:generate-preview',
      'marketplace:invalidate-cache', 'marketplace:read-component',
      'chatgpt:sign-in', 'openrouter:sign-in', 'dialog:open-folder',
    ];
    for (const name of stillRefused) expect(live, name).not.toContain(name);
  });
});
