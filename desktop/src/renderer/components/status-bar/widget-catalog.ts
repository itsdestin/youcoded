// Every status bar widget (name, hint, on by default) and which of them this device shows.
import { shareSetting, SHARED_SETTING_EVENT } from '../../state/shared-settings';
import { useState, useCallback, useEffect } from 'react';
import { type WidgetId } from '../../state/status-widgets';

// Widget categories and definitions with info tooltips
// defaultVisible: true = shown for new installs, false = opt-in only
interface WidgetDef {
  id: WidgetId;
  label: string;
  defaultVisible: boolean;
  locked?: boolean;     // core control — always on, non-toggleable in the config menu
  description: string;  // Its first sentence is the row's hint in the config popup
  /** A hint written for the row when the first sentence would drop a caveat the user needs. */
  hint?: string;
}

interface WidgetCategory {
  name: string;
  widgets: WidgetDef[];
}

export const WIDGET_CATEGORIES: WidgetCategory[] = [
  // WHY first and locked: these are the controls the bar always draws. Listing
  // them here (instead of a lone "always on" tag beside Tags & note) tells the
  // user up front what cannot be switched off, so the rows below are all choices.
  {
    name: 'Always on', // WHY sentence case (labels batch): feeds the section heading below verbatim.
    widgets: [
      {
        id: 'model',
        label: 'Model',
        defaultVisible: true,
        locked: true,
        description: 'Which model this session is using. Click it to switch models.',
      },
      {
        id: 'permission-mode',
        label: 'Permissions',
        defaultVisible: true,
        locked: true,
        description: 'How much Claude may do without asking first. Click it to change the mode.',
      },
      {
        id: 'session-tags',
        label: 'Tags & note',
        defaultVisible: true,
        locked: true,
        description: 'Tag the current session and attach a freeform note. Always shown next to the model and permission controls.',
      },
      {
        id: 'announcement',
        label: 'Announcements',
        defaultVisible: true,
        locked: true,
        description: 'Messages from the YouCoded team — new releases, outages, tips. Click the announcement in the bar to read the whole message.',
      },
      {
        // Always on: it is where an available update shows.
        id: 'version',
        label: 'Version',
        defaultVisible: true,
        locked: true,
        description: 'Current YouCoded version. Glows when an update is available.',
      },
    ],
  },
  {
    name: 'Rate limits',
    widgets: [
      {
        id: 'usage-5h',
        label: '5h usage',
        defaultVisible: true,
        description: 'Shows how much of your 5-hour rate limit you\'ve used. Resets on a rolling window.',
        hint: 'How much of your 5-hour limit you\'ve used; it resets on a rolling window.',
      },
      {
        id: 'usage-7d',
        label: '7d usage',
        defaultVisible: true,
        description: 'Shows how much of your 7-day rate limit you\'ve used. Resets on a rolling window.',
        hint: 'How much of your 7-day limit you\'ve used; it resets on a rolling window.',
      },
    ],
  },
  {
    name: 'Session',
    widgets: [
      {
        id: 'context',
        label: 'Context %',
        defaultVisible: true,
        description: 'How much of your assistant\'s conversation memory remains. Lower means it may forget earlier context.',
      },
      {
        id: 'session-cost',
        label: 'Session cost',
        defaultVisible: false,
        description: 'Estimated cost of this session in USD. On Pro and Max plans this is only for information (you\'re not charged for it).',
        hint: 'Estimated cost in US dollars — only an estimate on Pro and Max plans, which aren\'t billed per token.',
      },
      {
        id: 'session-time',
        label: 'Session duration',
        defaultVisible: false,
        description: 'Total session time and how much of it your assistant spent thinking. Helps you understand your workflow pace.',
      },
      {
        id: 'active-ratio',
        label: 'Active ratio',
        defaultVisible: false,
        description: 'What percentage of the session your assistant was actively thinking. Low means you\'re mostly reading; high means it is doing heavy lifting.',
      },
    ],
  },
  {
    name: 'Tokens',
    widgets: [
      {
        id: 'tokens-in',
        label: 'Input tokens',
        defaultVisible: false,
        description: 'Total text sent to your assistant this session, counted in tokens (pieces of words). Includes your messages, files and its instructions.',
      },
      {
        id: 'tokens-out',
        label: 'Output tokens',
        defaultVisible: false,
        description: 'Total tokens your assistant has written this session. Higher means longer replies.',
      },
      {
        id: 'cache-stats',
        label: 'Cache efficiency',
        defaultVisible: false,
        description: 'How much text was reused from earlier compared with how much was newly saved for reuse. More reuse means faster, cheaper replies.',
      },
      {
        // The id stays 'cache-hit-rate' on purpose — it is the persisted key for
        // everyone who already turned this chip on. Only what it MEASURES and
        // what it is CALLED changed; renaming the id would silently reset them.
        id: 'cache-hit-rate',
        label: 'Context reuse',
        defaultVisible: false,
        description: 'How much of each message to the AI was reused instead of read again. Reused context is cheaper and much faster.',
      },
      {
        id: 'output-speed',
        label: 'Output speed',
        defaultVisible: false,
        description: 'Average output tokens per second across the session. Varies by model — Haiku is fastest, Opus is slowest.',
      },
    ],
  },
  {
    name: 'Code',
    widgets: [
      {
        id: 'code-changes',
        label: 'Code changes',
        defaultVisible: false,
        description: 'Lines of code added and removed this session. A quick productivity snapshot.',
      },
      {
        id: 'git-branch',
        label: 'Git branch',
        defaultVisible: false,
        description: 'The project folder’s Git repository and branch (which line of saved versions you’re on).',
      },
    ],
  },
  {
    name: 'Tasks',
    widgets: [
      {
        id: 'open-tasks',
        label: 'Open tasks',
        defaultVisible: true,
        description: 'Chip showing tasks Claude is tracking in the current session (running + pending counts). Hides when there are no open tasks. Click to see the full list.',
      },
    ],
  },
  {
    name: 'App',
    widgets: [
      {
        id: 'sync-warnings',
        label: 'Sync warnings',
        defaultVisible: true,
        description: 'Alerts when sync isn\'t working (no internet, out-of-date copies, skills not yet synced).',
      },
      {
        id: 'theme',
        label: 'Theme',
        defaultVisible: true,
        description: 'Shows the active theme. Click to cycle through your configured themes.',
      },
    ],
  },
];

// Flat list for iteration
const ALL_WIDGET_DEFS = WIDGET_CATEGORIES.flatMap((c) => c.widgets);
const DEFAULT_VISIBLE = new Set<WidgetId>(ALL_WIDGET_DEFS.filter((w) => w.defaultVisible).map((w) => w.id));

export const LOCKED_WIDGETS = new Set<WidgetId>(ALL_WIDGET_DEFS.filter((w) => w.locked).map((w) => w.id));

const STORAGE_KEY = 'youcoded-statusbar-widgets';

function loadVisibility(): Set<WidgetId> {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      const arr = JSON.parse(stored) as WidgetId[];
      // Only keep IDs that still exist in our definitions
      return new Set(arr.filter((id) => ALL_WIDGET_DEFS.some((w) => w.id === id)));
    }
  } catch { /* ignore */ }
  // Fresh install — use defaultVisible flags, not ALL
  return new Set(DEFAULT_VISIBLE);
}

function saveVisibility(visible: Set<WidgetId>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...visible]));
    shareSetting(STORAGE_KEY);
  } catch { /* ignore */ }
}

export function useWidgetVisibility() {
  const [visible, setVisible] = useState<Set<WidgetId>>(loadVisibility);
  useEffect(() => {
    const again = (e: Event) => { if ((e as CustomEvent).detail === STORAGE_KEY) setVisible(loadVisibility()); };
    window.addEventListener(SHARED_SETTING_EVENT, again);
    return () => window.removeEventListener(SHARED_SETTING_EVENT, again);
  }, []);

  const toggle = useCallback((id: WidgetId) => {
    setVisible((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      saveVisibility(next);
      return next;
    });
  }, []);

  return { visible, toggle };
}
