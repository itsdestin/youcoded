// @vitest-environment jsdom
// The new-chat form offers your own assistants beside the built-in two, and an assistant's own model comes
// and goes with the pick.
import { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NativeExtras, type Binding } from '../src/renderer/components/RuntimeBinding';
import { builtinAssistantViews, seedAssistants } from '../src/renderer/dev/workbench/fixtures/assistants';
import { ASSISTANTS_CHANGED_EVENT } from '../src/shared/assistant-types';

const usual: Binding = { providerId: 'p', modelId: 'usual' };
const own: Binding = { providerId: 'p', modelId: 'own' };
let picked: Binding;
let preset: string;

function Form({ catalog }: { catalog: string[] }) {
  const [binding, setBinding] = useState<Binding>(usual);
  const [id, setId] = useState('assistant');
  picked = binding; preset = id;
  const nb = {
    effectiveBinding: binding, setBinding,
    readyProviders: [{ id: 'p', type: 'openrouter', label: 'P', ready: true }],
    modelCatalog: catalog.map((m) => ({ id: m, providerId: 'p', label: m })),
    loadError: null, memVerdict: null,
  } as any;
  return <NativeExtras nb={nb} preset={id} onPreset={setId} />;
}

beforeEach(() => {
  const [recipe, study] = seedAssistants();
  (window as any).claude = {
    assistants: { list: vi.fn(async () => ({ assistants: [...builtinAssistantViews(), { ...recipe, defaultModel: own }, study], skipped: [] })) },
  };
});

const choose = (name: string) => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${name}`) }));

describe('choosing an assistant for a new chat', () => {
  it('brings its model, and leaving it puts yours back', async () => {
    render(<Form catalog={['usual', 'own']} />);
    await screen.findByRole('button', { name: /^Recipe editor/ });
    choose('Recipe editor');
    expect(preset).toBe(seedAssistants()[0].id);
    expect(picked).toEqual(own);
    choose('Study helper');
    expect(picked).toEqual(usual);
    choose('Coder');
    expect(preset).toBe('coder');
    expect(picked).toEqual(usual);
  });

  it('keeps yours and says so when its model is not set up here', async () => {
    render(<Form catalog={['usual']} />);
    await screen.findByRole('button', { name: /^Recipe editor/ });
    choose('Recipe editor');
    expect(picked).toEqual(usual);
    expect(screen.getByText(/usual model isn’t set up here/)).toBeTruthy();
  });

  it('offers an assistant saved while the form is already on screen', async () => {
    const [recipe, study] = seedAssistants();
    const list = vi.fn()
      .mockResolvedValueOnce({ assistants: [...builtinAssistantViews(), recipe], skipped: [] })
      .mockResolvedValue({ assistants: [...builtinAssistantViews(), recipe, study], skipped: [] });
    (window as any).claude = { assistants: { list } };
    render(<Form catalog={['usual']} />);
    await screen.findByRole('button', { name: /^Recipe editor/ });
    expect(screen.queryByRole('button', { name: /^Study helper/ })).toBeNull();
    window.dispatchEvent(new CustomEvent(ASSISTANTS_CHANGED_EVENT));
    expect(await screen.findByRole('button', { name: /^Study helper/ })).toBeTruthy();
  });

  it('shows the built-in two when the list cannot be read', async () => {
    (window as any).claude = { assistants: { list: vi.fn(async () => { throw new Error('no'); }) } };
    render(<Form catalog={['usual']} />);
    expect(screen.getByRole('button', { name: /^Assistant/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^Coder/ })).toBeTruthy();
  });
});
