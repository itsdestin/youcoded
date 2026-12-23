import { useEffect, useRef } from 'react';

/** Coming back to the window: another device may have changed what this page listed, with nothing telling it. */
export function useOnWindowFocus(callback: () => void): void {
  const ref = useRef(callback);
  ref.current = callback;
  useEffect(() => {
    const onFocus = () => ref.current();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);
}
