import { useEffect } from 'react';
import { BuddyMascot } from './BuddyMascot';
import { ThemeProvider } from '../../state/theme-context';

export function BuddyMascotApp() {
  useEffect(() => {
    document.body.setAttribute('data-mode', 'buddy-mascot');
  }, []);

  // ThemeProvider: without it every theme mascot falls back to the emoji.
  return (
    <ThemeProvider>
      <BuddyMascot />
    </ThemeProvider>
  );
}
