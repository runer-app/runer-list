import { platformKind } from '@runer/platform-tauri';
import type { Shell } from '@runer/ui';
import { getCurrentWindow } from '@tauri-apps/api/window';

/** Linux and Windows desktops: the window has no system title bar (`tauri.linux.conf.json`, `tauri.windows.conf.json`). */
export const ownTitleBar = platformKind() === 'desktop' && !/Mac/.test(navigator.userAgent);

/**
 * The window's own chrome. On macOS the title bar is an overlay
 * (tauri.conf.json): the app runs up to the top edge and the traffic
 * lights sit over the sidebar. On Linux and Windows there is none, and the
 * app draws its own buttons top right (`windowControls`). Either way the UI
 * keeps that much room free (`--titlebar`, theme.css) and the top edge drags
 * the window.
 */
export function setUpChrome(): void {
  if (platformKind() === 'desktop') {
    document.documentElement.style.setProperty('--titlebar', '36px');
  }
  // No webview menu (Reload, Inspect) outside text fields, which keep copy and paste.
  // Dev builds keep it for Inspect.
  if (!import.meta.env.DEV) {
    document.addEventListener('contextmenu', (e) => {
      if (!(e.target instanceof Element && e.target.closest('input, textarea, [contenteditable]'))) {
        e.preventDefault();
      }
    });
  }
}

/** Minimize, maximize and close for the app's own title bar; none where the system draws them. */
export function windowControls(): Shell['windowControls'] {
  if (!ownTitleBar) return undefined;
  const w = getCurrentWindow();
  return {
    minimize: () => w.minimize(),
    toggleMaximize: () => w.toggleMaximize(),
    close: () => w.close(),
    onMaximized(cb) {
      const report = () => void w.isMaximized().then(cb, () => undefined);
      report();
      const off = w.onResized(report);
      return () => void off.then((f) => f());
    },
  };
}
