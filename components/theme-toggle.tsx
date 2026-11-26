'use client';

import { useSyncExternalStore } from 'react';
import { Moon, Sun } from 'lucide-react';
import { readTheme, setTheme, subscribeToPreferences } from '@/lib/studio-preferences';

export function ThemeToggle({ inSidebar = false }: { inSidebar?: boolean }) {
  const dark = useSyncExternalStore(subscribeToPreferences, readTheme, () => 'light') === 'dark';
  return <button
    type="button"
    className={inSidebar ? 'sidebar-action sidebar-theme' : 'header-icon-button'}
    aria-label="Warm Editorial Darkroom theme"
    aria-pressed={dark}
    title={dark ? 'Switch to Light theme' : 'Switch to Warm Editorial Darkroom'}
    onClick={() => setTheme(dark ? 'light' : 'dark')}
  >
    {dark ? <Moon size={18} aria-hidden="true" /> : <Sun size={18} aria-hidden="true" />}
    {inSidebar && <span className="sidebar-theme-label sidebar-text"><small>Theme</small>{dark ? 'Warm Editorial Darkroom' : 'Light'}</span>}
  </button>;
}
