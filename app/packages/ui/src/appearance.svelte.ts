/**
 * How the app looks: a theme, in light or dark. Light or dark is the
 * device's. The theme follows the account (`ClientCore.settings`); a copy
 * of both is kept in the webview's own storage, read synchronously, so the
 * first paint, and the app before anyone signs in, are already in the right
 * colors. The colors themselves are in theme.css, under `[data-theme]` and
 * `[data-mode]` on the root element.
 */

export const THEMES = ['default', 'harbor', 'ember'] as const;
export type Theme = (typeof THEMES)[number];
/** `system` follows the device's light or dark setting. */
export type Mode = 'system' | 'light' | 'dark';

const KEY = 'runer.appearance';

/** The choice, and the mode it comes to: `resolved` is what is drawn now. */
export const appearance = $state<{ theme: Theme; mode: Mode; resolved: 'light' | 'dark' }>({ theme: 'default', mode: 'system', resolved: 'dark' });

let systemLight: MediaQueryList | null = null;
/** The theme this device had stored at start, if it had one. */
let stored: Theme | undefined;

/** The app entry calls this once, before mounting the UI. */
export function startAppearance(): void {
  systemLight = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: light)') : null;
  systemLight?.addEventListener('change', apply);
  const kept = read();
  stored = knownTheme(kept.theme);
  appearance.theme = stored ?? 'default';
  appearance.mode = kept.mode === 'light' || kept.mode === 'dark' ? kept.mode : 'system';
  apply();
}

/** `theme` if this app has it; a newer app's theme, or none, is `undefined`. */
export function knownTheme(theme: unknown): Theme | undefined {
  return THEMES.includes(theme as Theme) ? (theme as Theme) : undefined;
}

/** The theme stored on this device at start: what it hands to an account that has none. */
export function storedTheme(): Theme | undefined {
  return stored;
}

/** The account's theme, drawn and kept as this device's copy. One this app doesn't know counts as unset: the copy stays. */
export function followTheme(theme: string | undefined): void {
  const known = knownTheme(theme);
  if (known !== undefined && known !== appearance.theme) setTheme(known);
}

export function setTheme(theme: Theme): void {
  appearance.theme = theme;
  write();
  apply();
}

export function setMode(mode: Mode): void {
  appearance.mode = mode;
  write();
  apply();
}

function apply(): void {
  appearance.resolved = appearance.mode === 'system' ? (systemLight?.matches ? 'light' : 'dark') : appearance.mode;
  document.documentElement.dataset['theme'] = appearance.theme;
  document.documentElement.dataset['mode'] = appearance.resolved;
}

// Storage can be missing or refuse (a private window): the choice then lasts until the app closes.
function read(): { theme?: unknown; mode?: unknown } {
  try {
    return (JSON.parse(localStorage.getItem(KEY) ?? '{}') as { theme?: unknown; mode?: unknown } | null) ?? {};
  } catch {
    return {};
  }
}

function write(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ theme: appearance.theme, mode: appearance.mode }));
  } catch {
    // Kept for this run only.
  }
}
