/**
 * The only thing each shell implements. client-core depends
 * on these interfaces and nothing else: no DOM, no Tauri, no Node.
 *
 * Keys and crypto are in the vault (`vault.ts`), which is Rust on every
 * platform. There is no secrets store here: only the vault touches the
 * keychain.
 */

import type { Vault } from './vault.js';

export * from './vault.js';

/** Key-value plus ordered ranges. Everything stored here is already ciphertext. */
export interface LocalStore {
  get(table: string, key: string): Promise<Uint8Array | null>;
  put(table: string, key: string, value: Uint8Array): Promise<void>;
  delete(table: string, key: string): Promise<void>;
  /** Entries of `table` whose key starts with `prefix`, in key order. */
  range(table: string, prefix: string, opts?: { after?: string; limit?: number }): AsyncIterable<[string, Uint8Array]>;
  /** All-or-nothing: if `fn` throws, none of its writes stay. */
  tx<T>(fn: (tx: LocalStore) => Promise<T>): Promise<T>;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  /** Parsed JSON body, or `undefined` when there is none. */
  body: unknown;
}

/** A WebSocket carrying JSON text frames (Sync §1). */
export interface Socket {
  send(frame: unknown): void;
  onMessage(cb: (frame: unknown) => void): () => void;
  onClose(cb: (info: { code: number; reason: string }) => void): () => void;
  close(): void;
}

/**
 * HTTP and WebSocket to the server. The implementation holds the session
 * cookie and sends the configured `Origin` on every mutation and upgrade.
 */
export interface Transport {
  request(method: string, path: string, body?: unknown): Promise<HttpResponse>;
  openSocket(path: string): Promise<Socket>;
}

/** Incoming invite links (`runer://join…`). */
export interface LinkSource {
  /** The link the app was opened with, if any. */
  initial(): Promise<string | null>;
  onLink(cb: (url: string) => void): () => void;
}

export interface Lifecycle {
  isOnline(): boolean;
  onForeground(cb: () => void): () => void;
  onBackground(cb: () => void): () => void;
  onOnline(cb: () => void): () => void;
  onOffline(cb: () => void): () => void;
  /**
   * The OS woke the app in the background to refresh (iOS only). `cb` runs
   * for every wake, also one that came before it subscribed; the OS hears
   * the app is done once the promises settle, resolved or rejected.
   */
  onWake(cb: () => Promise<void>): () => void;
}

/** A local notification the device should have scheduled. */
export interface Reminder {
  /** Stable, so the platform can tell what changed. */
  id: string;
  at: Date;
  title: string;
  body?: string;
}

export interface Notifier {
  /** Most reminders the OS keeps pending at once (64 on iOS). */
  readonly maxPending: number;
  /** Makes the scheduled set exactly `reminders`. */
  replaceAll(reminders: Reminder[]): Promise<void>;
  permission(): Promise<'granted' | 'denied' | 'prompt'>;
  /** Asks the OS (Settings → notifications); the state afterwards. */
  requestPermission(): Promise<'granted' | 'denied' | 'prompt'>;
  /** Opens the app's page in the OS's settings (iOS); rejects where there is none. */
  openSettings(): Promise<void>;
}

/**
 * What the home screen widget shows: Today in the user's order, then
 * tomorrow's tasks, so it is still right after midnight. Titles, times,
 * list names and the clock only when the widget may show titles. It sits
 * outside the app's encryption.
 */
export interface WidgetSnapshot {
  tasks: {
    /** `YYYY-MM-DD`. */
    due: string;
    title?: string;
    /** The task's time (`Item.remindAt`), Unix milliseconds. */
    at?: number;
    /** The list's name; empty for an untitled list. */
    list?: string;
  }[];
  /** The account's clock setting; unset follows the device. */
  clock?: '12h' | '24h';
  /** This device's theme (the UI's name for it), for the widget's accent color. */
  theme?: string;
}

/** The home screen widget (iOS). */
export interface Widget {
  /** Replaces what the widget shows; `null` deletes it (sign-out). */
  save(snapshot: WidgetSnapshot | null): Promise<void>;
}

export interface PlatformInfo {
  kind: 'desktop' | 'ios' | 'android' | 'node';
}

export interface Platform {
  vault: Vault;
  storage: LocalStore;
  transport: Transport;
  links: LinkSource;
  lifecycle: Lifecycle;
  notifications: Notifier;
  /** Only where there is one (iOS). */
  widget?: Widget;
  info: PlatformInfo;
}
