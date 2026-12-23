// The "archived — not in Claude's context" hover hint, only on entries that have one (a
// Tooltip per entry is too costly while streaming). It sits BESIDE the entry and applies what
// <Tooltip> gives a stand-in onto the entry element: wrapping the entry only when hinted would
// change its parent type, and React would rebuild every message above a new /compact line.
// Guard: tests/timeline-entry-hint.test.tsx.
import React, { useLayoutEffect, useRef } from 'react';
import { Tooltip } from './ui';

/** React prop → native event. React's onFocus/onBlur bubble, i.e. focusin/focusout. */
const EVENTS: ReadonlyArray<readonly [string, string]> = [
  ['onPointerEnter', 'pointerenter'],
  ['onPointerLeave', 'pointerleave'],
  ['onPointerDown', 'pointerdown'],
  ['onPointerMove', 'pointermove'],
  ['onPointerUp', 'pointerup'],
  ['onPointerCancel', 'pointercancel'],
  ['onFocus', 'focusin'],
  ['onBlur', 'focusout'],
];

const ATTRS = ['data-hint', 'aria-label', 'aria-describedby'] as const;

type StandInProps = {
  entryKey: string;
  getEntry: (key: string) => HTMLElement | undefined;
  ref?: React.Ref<HTMLElement>;
  [prop: string]: unknown;
};

function setRef(ref: React.Ref<HTMLElement> | undefined, node: HTMLElement | null): void {
  if (typeof ref === 'function') ref(node);
  else if (ref && typeof ref === 'object') (ref as React.MutableRefObject<HTMLElement | null>).current = node;
}

function EntryStandIn(props: StandInProps) {
  // Latest props: listeners attach once, but Tooltip passes fresh closures every render.
  const latest = useRef(props);
  latest.current = props;
  const { entryKey, getEntry } = props;

  useLayoutEffect(() => {
    const el = getEntry(entryKey);
    if (!el) return;
    setRef(latest.current.ref, el);
    const bound = EVENTS.map(([prop, type]) => {
      const fn = (e: Event) => {
        const handler = latest.current[prop];
        // Tooltip reads only pointerType/clientX/clientY, same names natively.
        if (typeof handler === 'function') handler(e);
      };
      el.addEventListener(type, fn);
      return [type, fn] as const;
    });
    return () => {
      for (const [type, fn] of bound) el.removeEventListener(type, fn);
      for (const name of ATTRS) el.removeAttribute(name);
      setRef(latest.current.ref, null);
    };
  }, [entryKey, getEntry]);

  // Every commit: aria-describedby and the hint text change.
  useLayoutEffect(() => {
    const el = getEntry(entryKey);
    if (!el) return;
    for (const name of ATTRS) {
      const value = props[name];
      if (value == null) el.removeAttribute(name);
      else el.setAttribute(name, String(value));
    }
  });

  return null;
}

/** Render as the entry's NEXT SIBLING inside the same keyed fragment. */
export function TimelineEntryHint({ text, entryKey, getEntry }: {
  text: string;
  entryKey: string;
  getEntry: (key: string) => HTMLElement | undefined;
}) {
  return (
    <Tooltip text={text}>
      <EntryStandIn entryKey={entryKey} getEntry={getEntry} />
    </Tooltip>
  );
}
