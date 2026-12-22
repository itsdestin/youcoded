// The buddy's "Minimize to tray" switch in Settings → Buddy Floater.
import React from 'react';
import { SettingRow, Toggle } from './ui';
import type { BuddyStyle } from '../../shared/types';

// Also read by App.tsx's launch path and passed to every buddy.show().
const BUDDY_STYLE_KEY = 'youcoded-buddy-style';
export function readBuddyStyle(): BuddyStyle {
  return localStorage.getItem(BUDDY_STYLE_KEY) === 'tray' ? 'tray' : 'floating';
}
export function saveBuddyStyle(style: BuddyStyle): void {
  localStorage.setItem(BUDDY_STYLE_KEY, style);
}

export function trayPlaceName(platform: string | null): string {
  return platform === 'darwin' ? 'menu bar' : 'taskbar';
}

export function BuddyStyleRow({ style, platform, onChange }: {
  style: BuddyStyle;
  platform: string | null;
  onChange: (next: BuddyStyle) => void;
}) {
  return (
    <SettingRow
      variant="item"
      title="Minimize to tray"
      description={`Show the buddy as an icon in your ${trayPlaceName(platform)} instead of floating on your desktop. Click it to open the chat.`}
      control={
        <Toggle
          checked={style === 'tray'}
          onChange={(on) => onChange(on ? 'tray' : 'floating')}
          aria-label="Minimize to tray"
        />
      }
    />
  );
}
