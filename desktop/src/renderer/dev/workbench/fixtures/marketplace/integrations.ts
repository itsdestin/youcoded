// Integrations for the Marketplace rail and detail popup. Three entries cover its three looks: needs
// sign-in (Connect), connected, and not available on this computer. Invented values.
import type { IntegrationEntry, IntegrationState } from '../../../../../shared/types';

export type WorkbenchIntegration = IntegrationEntry & { state: IntegrationState };

export const WORKBENCH_INTEGRATIONS: WorkbenchIntegration[] = [
  {
    slug: 'google-workspace',
    displayName: 'Google Workspace',
    tagline: 'Gmail, Calendar and Drive in your conversations.',
    longDescription: 'Lets the assistant read and draft email, check your calendar and find files in Drive.\n\nYou sign in with Google once; nothing is stored outside your computer.',
    kind: 'plugin',
    setup: { type: 'plugin', pluginId: 'google-workspace', requiresOAuth: true, oauthProvider: 'Google', postInstallCommand: '/google-services-setup' },
    status: 'available',
    accentColor: '#4285F4',
    lifeArea: ['work'],
    tags: ['email', 'calendar'],
    state: { slug: 'google-workspace', installed: true, connected: false },
  },
  {
    slug: 'todoist',
    displayName: 'Todoist',
    tagline: 'Add and check off tasks by asking.',
    kind: 'mcp',
    setup: { type: 'api-key', keyName: 'TODOIST_API_TOKEN' },
    status: 'available',
    accentColor: '#E44332',
    tags: ['tasks'],
    state: { slug: 'todoist', installed: true, connected: true },
  },
  {
    slug: 'imessage',
    displayName: 'iMessage',
    tagline: 'Read and send texts from your Mac.',
    kind: 'shell',
    setup: { type: 'macos-only' },
    status: 'available',
    platforms: ['darwin'],
    tags: ['messages'],
    state: { slug: 'imessage', installed: false, connected: false },
  },
];
