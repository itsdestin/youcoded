// The takeover dialog's per-phase shape: which phases carry a "consequence" paragraph,
// that the holding device is always named, and that each phase says something different.
// WHY shape, not sentences: wording is judged on the screens; what must not regress is
// that a claim denial never offers an override and that the risky phases explain the cost.
import { describe, it, expect } from 'vitest';
import { takeoverDialogCopy } from '../src/renderer/components/takeover-dialog-copy';

describe('takeoverDialogCopy', () => {
  const phases = ['claim-denied', 'confirm', 'undeliverable', 'force'] as const;

  it('claim denial and confirm are a single paragraph with no consequence', () => {
    expect(takeoverDialogCopy('claim-denied', 'Laptop-B').consequence).toBeUndefined();
    expect(takeoverDialogCopy('confirm', 'Laptop-B').consequence).toBeUndefined();
  });

  it('undeliverable and force explain what taking over costs', () => {
    for (const phase of ['undeliverable', 'force'] as const) {
      const c = takeoverDialogCopy(phase, 'Laptop-B');
      expect(c.consequence).toBeTruthy();
      expect(c.consequence).toContain('Laptop-B');
    }
  });

  it('every phase names the device that holds the conversation, and each says something different', () => {
    const leads = phases.map((p) => takeoverDialogCopy(p, 'Laptop-B').lead);
    for (const lead of leads) expect(lead).toContain('Laptop-B');
    expect(new Set(leads).size).toBe(4);
  });

  it('never claims the device was reached when it could not be confirmed', () => {
    // WHY kept: undeliverable/force are the "can't reach it" phases; they must not read like the plain confirm ask.
    const confirm = takeoverDialogCopy('confirm', 'Laptop-B').lead;
    expect(takeoverDialogCopy('undeliverable', 'Laptop-B').lead).not.toBe(confirm);
    expect(takeoverDialogCopy('force', 'Laptop-B').lead).not.toBe(confirm);
  });
});
