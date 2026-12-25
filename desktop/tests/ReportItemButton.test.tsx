// @vitest-environment jsdom
// A marketplace item's flag: report the item (signed in), or hide everything from its maker (anyone, this device).
import React from 'react';
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

let signedIn = true;
const startSignIn = vi.fn();
vi.mock('../src/renderer/state/account-context', () => ({ useAccount: () => ({ signedIn, startSignIn, signInPending: false, signInError: null }) }));

import ReportItemButton from '../src/renderer/components/marketplace/ReportItemButton';
import { isHiddenMaker, resetHiddenMakersForTests, showMaker, hideMaker } from '../src/renderer/state/hidden-makers';

// jsdom gives no usable localStorage here (as in runtime-default.test.tsx): a Map-backed stand-in for the file.
const store = new Map<string, string>();
beforeAll(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, writable: true,
    value: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    },
  });
});

const reportItem = vi.fn();
beforeEach(() => {
  store.clear(); resetHiddenMakersForTests();
  signedIn = true;
  reportItem.mockReset();
  (window as unknown as { claude: unknown }).claude = { marketplaceApi: { reportItem } };
});

const open = (props: Partial<React.ComponentProps<typeof ReportItemButton>> = {}) => {
  render(<ReportItemButton kind="plugin" itemId="bundle/thing" name="Thing" author="Alice" {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Report Thing' }));
};

const toReport = () => fireEvent.click(screen.getByRole('button', { name: /^Report this skill/ }));

describe('ReportItemButton', () => {
  it('offers two choices first; Report opens its own page and sends under the item\'s kind and id, with the reason', async () => {
    reportItem.mockResolvedValue({ ok: true });
    open();
    expect(screen.getByRole('button', { name: /^Hide everything from Alice/ })).toBeInTheDocument();
    toReport();
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: '  steals passwords ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Report sent'));
    expect(reportItem).toHaveBeenCalledWith({ item_kind: 'plugin', item_id: 'bundle/thing', reason: 'steals passwords' });
  });

  it('says the hourly limit only when the server says so, and a plain retry line otherwise', async () => {
    reportItem.mockResolvedValueOnce({ ok: false, status: 429 }).mockResolvedValueOnce({ ok: false, status: 500 });
    open(); toReport();
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(await screen.findByText(/a lot of reports this hour/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(await screen.findByText("Couldn't send the report. Try again.")).toBeInTheDocument();
  });

  it('signed out, the report page is one Sign in to report button, no greyed-out form', () => {
    signedIn = false;
    open(); toReport();
    expect(screen.queryByLabelText(/Reason/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send report' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to report' }));
    expect(startSignIn).toHaveBeenCalled();
  });

  it('hiding the maker works signed out, and takes effect when the confirmation closes', () => {
    signedIn = false;
    const onHidden = vi.fn();
    open({ onHidden });
    fireEvent.click(screen.getByRole('button', { name: /^Hide everything from Alice/ }));
    expect(screen.getByRole('status')).toHaveTextContent("Alice's items no longer show");
    // The hide waits for the dialog to close, so the item's own page is not swapped to "not found" under it.
    expect(store.get('youcoded-hidden-makers')).toBeUndefined();
    expect(onHidden).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    expect(onHidden).toHaveBeenCalledTimes(1);
    expect(isHiddenMaker('alice ', JSON.parse(store.get('youcoded-hidden-makers')!))).toBe(true);
    expect(reportItem).not.toHaveBeenCalled();
  });

  it('for YouCoded\'s own items there is nothing to hide, so it opens straight on the report page', () => {
    open({ author: 'YouCoded' });
    expect(screen.queryByRole('button', { name: /Hide everything/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send report' })).toBeInTheDocument();
  });
});

describe('hidden makers', () => {
  it('match without case or outer spaces, never twice, and come back when shown again', () => {
    hideMaker('Alice'); hideMaker(' alice ');
    const list = JSON.parse(store.get('youcoded-hidden-makers')!);
    expect(list).toEqual(['Alice']);
    expect(isHiddenMaker('ALICE', list)).toBe(true);
    expect(isHiddenMaker(undefined, list)).toBe(false);
    showMaker('alice');
    expect(JSON.parse(store.get('youcoded-hidden-makers')!)).toEqual([]);
  });
});
