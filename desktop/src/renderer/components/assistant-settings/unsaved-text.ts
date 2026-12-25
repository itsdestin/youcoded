import { createContext, useContext, useEffect, useId } from 'react';

// A form on an Assistant settings page says when it holds unsaved typing, so a link that would switch pages
// (and so unmount the form) asks first.
export const UnsavedTextContext = createContext<(id: string, unsaved: boolean) => void>(() => {});

export function useUnsavedText(unsaved: boolean): void {
  const report = useContext(UnsavedTextContext);
  const id = useId();
  useEffect(() => {
    report(id, unsaved);
    return () => report(id, false);
  }, [report, id, unsaved]);
}
