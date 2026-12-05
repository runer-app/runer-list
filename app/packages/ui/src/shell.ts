import type { ClientCore } from '@runer/client-core';

/**
 * What the app entry hands the UI: getting a `ClientCore`, with the
 * platform already chosen. The UI never sees a platform.
 */
export interface Shell {
  /** The server the Welcome screen suggests. */
  defaultServer: string;
  /** The app's version, shown on Welcome and in Settings. */
  version?: string;
  /** The account kept on this device, or `null` for Welcome. */
  resume(): Promise<ClientCore | null>;
  /** `name` is what the people the user shares lists with see; optional, empty for none. */
  signUp(server: string, name: string): Promise<{ core: ClientCore; accountKeyWords: string[] }>;
  /** `null` for a typo in the words, caught before any request. */
  signIn(server: string, words: string[]): Promise<ClientCore | null>;
  /** Invite links the app was opened with, or that arrive while it runs. */
  links?: { initial(): Promise<string | null>; onLink(cb: (link: string) => void): () => void };
  /** The device's log, lines of `<unix ms> <text>`, shown under Settings → Diagnostics. */
  debugLog?: DebugLog;
  /** Opens runer.app's privacy or support page in the browser, linked from Settings. */
  openSite?: (page: 'privacy' | 'support') => Promise<void>;
  /** Opens a mail draft to support with the app version and platform, linked from Settings. */
  reportProblem?: () => Promise<void>;
  /** Desktop builds with an update feed: an update was downloaded, and restarting runs it. */
  update?: AppUpdate;
  /** Desktop: a reminder came due while the window is focused. The text is the notification's (no title with reminder privacy on). */
  onReminder?: (cb: (r: { title: string; body?: string | null }) => void) => () => void;
}

export interface AppUpdate {
  /** Called once, when an update is ready. */
  onReady(cb: () => void): void;
  /** Restarts into the update; rejects if it couldn't be installed. */
  restart(): Promise<void>;
}

export interface DebugLog {
  read(): Promise<string>;
  clear(): Promise<void>;
}
