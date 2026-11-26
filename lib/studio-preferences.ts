type Theme = 'light' | 'dark';
const themeKey = 'toolstack-theme';
const railKey = 'toolstack-studio-rail';
const changeEvent = 'toolstack-preference-change';

export const studioPreferencesScript = `try {
  const root = document.documentElement;
  if (localStorage.getItem('${themeKey}') === 'dark') root.dataset.theme = 'dark';
  if (localStorage.getItem('${railKey}') === 'collapsed') root.dataset.studioRail = 'collapsed';
} catch {}`;

function applyPreference(key: string, value: string | null) {
  const { dataset } = document.documentElement;
  if (key === themeKey) dataset.theme = value === 'dark' ? 'dark' : 'light';
  if (key === railKey) dataset.studioRail = value === 'collapsed' ? 'collapsed' : 'expanded';
}

function savePreference(key: string, value: string) {
  applyPreference(key, value);
  try { localStorage.setItem(key, value); } catch { /* Keep the current page usable when storage is unavailable. */ }
  window.dispatchEvent(new Event(changeEvent));
}

export function subscribeToPreferences(onChange: () => void) {
  function syncStorage(event: StorageEvent) {
    if (event.storageArea !== localStorage) return;
    if (event.key === null || event.key === themeKey) applyPreference(themeKey, event.newValue);
    if (event.key === null || event.key === railKey) applyPreference(railKey, event.newValue);
    onChange();
  }

  window.addEventListener(changeEvent, onChange);
  window.addEventListener('storage', syncStorage);
  return () => {
    window.removeEventListener(changeEvent, onChange);
    window.removeEventListener('storage', syncStorage);
  };
}

export function readTheme(): Theme {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function setTheme(theme: Theme) {
  savePreference(themeKey, theme);
}

export function readRailCollapsed() {
  return document.documentElement.dataset.studioRail === 'collapsed';
}

export function setRailCollapsed(collapsed: boolean) {
  savePreference(railKey, collapsed ? 'collapsed' : 'expanded');
}
