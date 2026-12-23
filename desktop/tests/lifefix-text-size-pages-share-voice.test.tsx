// @vitest-environment jsdom
// Things people could not find or could not tell had happened: text size at large zoom, a saved page file,
// and the voice vocabulary.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import ThemeButton from '../src/renderer/components/AppearanceSettings';
import { TextSizeRow } from '../src/renderer/components/appearance/TextSizeRow';
import VoiceVocabularyRow from '../src/renderer/components/assistant-settings/VoiceVocabularyRow';
import { PageSharingPage, PageShareButton } from '../src/renderer/components/pages/sharing/PageSharing';
import { PageHost } from '../src/renderer/components/pages/PageHost';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';

vi.mock('../src/renderer/components/ThemeScreen', () => ({ default: () => null }));
vi.mock('../src/renderer/state/theme-context', async (actual) => ({
  ...(await actual<Record<string, unknown>>()),
  useTheme: () => ({ activeTheme: { name: 'YouCoded Night', tokens: { canvas: '#000', panel: '#111', inset: '#222', accent: '#333' } } }),
}));
const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current, refreshPages: vi.fn().mockResolvedValue(undefined), setPagePinned: vi.fn(),
}));

const claude = (value: unknown) => { (window as any).claude = value; };
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete (window as any).claude; });

describe('Settings: the Appearance row says where text size lives', () => {
  it('names the text size on the computer, and follows the Text size buttons', async () => {
    claude({ zoom: { get: vi.fn(async () => 130), zoomIn: vi.fn(async () => 150) } });
    render(<><ThemeButton /><TextSizeRow /></>);
    expect(await screen.findByText('YouCoded Night · Text size 130%')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Bigger text' })); });
    expect(screen.getByText('YouCoded Night · Text size 150%')).toBeInTheDocument();
  });
  it('shows the theme alone where there is no text size to change', async () => {
    claude({});
    render(<ThemeButton />);
    expect(screen.getByText('YouCoded Night')).toBeInTheDocument();
  });
});

describe('Voice vocabulary in Assistant settings', () => {
  const bridge = { get: vi.fn(async () => ['Kokoro']), save: vi.fn() };
  it('has its own row, which opens the word list', async () => {
    claude({ capabilities: { nativeWindows: true }, voiceVocabulary: bridge });
    (window as any).__PLATFORM__ = 'electron';
    render(<VoiceVocabularyRow />);
    fireEvent.click(screen.getByText('Voice vocabulary'));
    expect(await screen.findByText('Kokoro')).toBeInTheDocument();
    delete (window as any).__PLATFORM__;
  });
  it('is not there where voice typing cannot use the words', () => {
    claude({ capabilities: { nativeWindows: true } });
    render(<VoiceVocabularyRow />);
    expect(screen.queryByText('Voice vocabulary')).toBeNull();
  });
});

const prepared = (over: object = {}) => ({ ok: true, prepId: 'p1', changes: ['Took out details'], notIncluded: [], entries: [], size: 10, tooBig: false, largeFiles: [], scan: { blocked: 0, asked: 0 }, ...over });
const sharing = (over: object = {}) => claude({ pageShare: {
  state: async () => ({ ok: true, mode: 'none', unpublished: false, installs: null }),
  prepare: async () => prepared(), discard: async () => ({ ok: true }),
  saveFile: async () => ({ ok: true, fileName: 'money-v2.page', version: 2 }), ...over } });
const SAVED = 'Saved money-v2.page. Send it to them; they open it with Add a page > Import a shared page.';

describe('Save as a file says what happened', () => {
  it('from Page settings', async () => {
    sharing();
    render(<PageSharingPage page={{ id: 'personal:money' } as any} share={{ kind: 'link', url: 'https://example.test/x', version: 2, installs: null, unpublished: false } as any} onShare={() => {}} />);
    expect(screen.queryByText(/^Saved/)).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText('Save as a file')); });
    expect(screen.getByText(SAVED)).toBeInTheDocument();
  });
  it('from the Share popup without GitHub', async () => {
    sharing({ publish: async () => ({ ok: false, code: 'NO_GITHUB', message: 'GitHub is not connected.' }) });
    render(<PageShareButton pageId="personal:money" name="Money" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByText('Only people I send it to'));
    fireEvent.click(await screen.findByRole('button', { name: 'Save as a file' }));
    expect(await screen.findByText(SAVED)).toBeInTheDocument();
  });
});

describe('the share summary', () => {
  it('does not credit an assistant, and names saved entries without gluing them into the sentence', async () => {
    sharing({ prepare: async () => prepared({ entries: [{ key: 'kids', count: 2 }, { key: 'done', count: 2 }] }) });
    render(<PageShareButton pageId="personal:money" name="Money" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
    expect(await screen.findByText('What was changed')).toBeInTheDocument();
    expect(screen.getByText(/^Your saved entries \(2 kids, 2 done\)\. Off: they are left out/)).toBeInTheDocument();
  });
});

describe('the Pages side list on a short window (large text)', () => {
  const page = { id: 'p:cards', name: 'Cards', description: '', icon: 'page', home: { kind: 'personal' as const }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [], openSites: [] };
  const show = (short: () => boolean, listeners = new Set<(e: { matches: boolean }) => void>()) => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('matchMedia', (q: string) => {
      const rail = q.includes('max-height');
      return { get matches() { return rail && short(); }, media: q,
        addEventListener: (_: string, l: (e: { matches: boolean }) => void) => { if (rail) listeners.add(l); },
        removeEventListener: (_: string, l: (e: { matches: boolean }) => void) => { listeners.delete(l); } };
    });
    snapshot.current.pages = [page];
    claude({ capabilities: {}, pages: { get: vi.fn(async () => ({ ok: true, page: { ...page, html: '<p>x</p>', data: null } })), list: vi.fn(async () => []) } });
    render(
      <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true, openPageId: 'p:cards' }, dispatch: vi.fn() }}>
        <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} onStartSession={() => true} />
      </ArtifactProvider>,
    );
    return ['Add a page', 'Manage pages'].map((name) => screen.getByRole('button', { name }).closest('.overflow-y-auto'));
  };
  it('lets the two buttons scroll with the list', async () => {
    const [add, manage] = show(() => true);
    expect(add).not.toBeNull();
    expect(manage).toBe(add);
  });
  it('keeps an open "Add a page" popup when the window becomes short', async () => {
    let short = false;
    const listeners = new Set<(e: { matches: boolean }) => void>();
    show(() => short, listeners);
    fireEvent.click(screen.getByRole('button', { name: 'Add a page' }));
    expect(screen.getByText('Import a shared page')).toBeInTheDocument();
    short = true;
    act(() => { listeners.forEach((l) => l({ matches: true })); });
    expect(screen.getByText('Import a shared page')).toBeInTheDocument();
  });
  it('keeps them pinned at normal height', async () => {
    expect(show(() => false)).toEqual([null, null]);
  });
});
