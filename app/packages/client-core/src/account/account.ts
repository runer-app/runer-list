/**
 * One signed-in account on one server (E2EE §3, §9): sign-up, sign-in,
 * silent re-auth, change of account key. The
 * vault holds every key and signs; this only talks to the server.
 */

import { fromBase64url, toBase64url } from '../base64url.js';
import { cleanName } from '../list/doc.js';
import type { Platform } from '../platform/index.js';
import { Writable } from '../readable.js';
import { catchUp } from '../sync/logs.js';
import type { AccountHandle, ListId, LogEvent, PublicIdentity, SignedEntry, VaultWarning } from '../platform/vault.js';

/** A non-2xx answer: the status and the API's error `code` (API reference: Conventions). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The limit a `list_limit` or `member_limit` names. */
    readonly limit?: number,
    /** From a `429`'s `Retry-After`. */
    readonly retryAfterMs = 1000,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** The longest `Retry-After` waited out, and how often: a longer wait fails the call instead. */
const MAX_RETRY_WAIT_MS = 60_000;
const RATE_LIMIT_RETRIES = 3;

/**
 * Runs `fn` and, when the server says to slow down (`429`), waits as long
 * as it asks and runs it again, without telling the user. `fn` is the whole
 * step, so a retried sign-in fetches a fresh challenge.
 */
export async function retryRateLimited<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 429 || attempt >= RATE_LIMIT_RETRIES || e.retryAfterMs > MAX_RETRY_WAIT_MS) throw e;
      await new Promise((r) => setTimeout(r, e.retryAfterMs));
    }
  }
}

/**
 * The protocol level this app speaks, sent on every request by the
 * transport (API reference: Protocol level), as `protocol/version.json` has
 * it. It moves only when the HTTP or WebSocket API breaks.
 */
export const PROTOCOL_LEVEL = 2;

/**
 * The server can't serve this app: `client_too_old` (a 426: the app must
 * update) or `server_too_old` (the server advertises a lower level than
 * this app speaks: its admin must update it). Nothing else will work.
 */
export function updateNeeded(e: unknown): 'app' | 'server' | null {
  if (!(e instanceof ApiError)) return null;
  return e.code === 'client_too_old' ? 'app' : e.code === 'server_too_old' ? 'server' : null;
}

interface LoginResult {
  bundle_gen: number;
  inbox_id: ListId;
}

interface Bundle {
  identity_bundle: string;
  bundle_gen: number;
}

/**
 * Settings that are the same on every device of the account (E2EE §3.3).
 * The server keeps them sealed (`settings_sealed`) and can't read them. What
 * belongs to one device (light or dark, the notification permission) stays
 * in that device's store.
 */
export interface AccountSettings {
  /** The format's version. */
  v: number;
  /** Times shown on a 12- or 24-hour clock; unset follows the device's language. */
  clock?: '12h' | '24h';
  /**
   * What the user is called, shown to the people they share lists with.
   * Optional; unset or empty means no name. The server holds no personal
   * information about an account, so the name lives here, sealed.
   */
  name?: string;
  /** The UI's color theme, by name; one this app doesn't know (a newer app's) counts as unset. */
  theme?: string;
  /** Notifications show the task title and list name; `false` shows a generic text. Unset means shown. */
  reminderTitles?: boolean;
  /** The home screen widget shows task titles; `false` shows only how many are due. Unset means shown. */
  widgetTitles?: boolean;
  /** What a newer app keeps here: carried along and sent back as it came. */
  [field: string]: unknown;
}

export type AccountSettingsChange = Partial<Pick<AccountSettings, 'clock' | 'name' | 'theme' | 'reminderTitles' | 'widgetTitles'>>;

const SETTINGS_VERSION = 1;
/** `LocalStore` tables, by vault handle, both sealed as for the server: the settings as this device has them, and a change the server hasn't taken yet. */
const SETTINGS_TABLE = 'account-settings';
const UNSENT_SETTINGS_TABLE = 'account-settings-unsent';
/** How often a write that lost the race to another device is tried again. */
const SETTINGS_RETRIES = 3;
const SETTINGS_RETRY_MS = 30_000;
/** At most one fetch in this long for `settings` frames, however many arrive. */
const SETTINGS_SIGNAL_MS = 3_000;

/** `LocalStore` table, by vault handle: there while new words haven't been confirmed as written down. */
const NEW_KEY_TABLE = 'account-key-new';
/**
 * How long after it was sent a new account key may still be taken by the server: twice what the server lets a rekey
 * challenge live (E2EE §9.2).
 */
const KEY_SETTLES_MS = 120_000;
/** A request of a key change without an answer in this long counts as unanswered. */
const KEY_ANSWER_MS = 30_000;

/**
 * A change of account key, until the user is done with it: the server may or may not have taken it (`unconfirmed`: the
 * old words must not be relied on), it didn't (`kept`: the old words still work), or it did, with the new words.
 */
export type KeyChange = 'unconfirmed' | 'kept' | { words: string[] };

/** What `notices` holds: news from a log, a list this account can no longer open (named as this device last saw it), one made here that waits for room, or an Inbox the server no longer has, whose changes wait here. */
export type Notice =
  | LogEvent
  | { kind: 'lost-access'; list: ListId; name: string }
  | { kind: 'no-room'; list: ListId; name: string; limit: number }
  | { kind: 'inbox-lost' };

export class Account {
  /** Security warnings seen so far. */
  readonly warnings = new Writable<VaultWarning[]>([]);
  /** Membership changes seen in our lists ("Anna joined"), and lists we lost access to, oldest first. */
  readonly notices = new Writable<Notice[]>([]);
  /**
   * What the user is called: `settings.name`, cleaned (`cleanName`). Empty
   * for an account without a name. The others in a shared list read it
   * from the list, where `ClientCore` writes it.
   */
  readonly name = new Writable<string>('');
  /**
   * When each new device signed in to this account, oldest first: those
   * this device hasn't been told about yet (E2EE §9.1). The server decides
   * which are new; it never names this device. Empty until it says.
   */
  readonly newDevices = new Writable<Date[]>([]);
  /** The server's `first_seen` of the newest in `newDevices`, which `dismissNewDevices` sends back. */
  private newDevicesUntil: string | null = null;
  /** The newest `first_seen` dismissed here: an answer that left before the dismissal reached the server doesn't bring it back. */
  private dismissedUntil = 0;
  /** The account's settings as this device knows them; `{v}` alone until one is set. */
  readonly settings = new Writable<AccountSettings>({ v: SETTINGS_VERSION });
  /** Set once the server can't serve this app (`updateNeeded`): sync stops and the UI asks for the update. */
  readonly update = new Writable<'app' | 'server' | null>(null);
  /** Lists whose log has an entry a newer app made (E2EE §4.5), seen since this app started: they stay read-only. */
  readonly newerLogs = new Writable<ReadonlySet<ListId>>(new Set());
  /** What `changeSettings` changed and the server hasn't taken yet. */
  private unsentSettings: AccountSettingsChange | null = null;
  private settingsRetry: ReturnType<typeof setTimeout> | undefined;
  /** What `handOver` was given and no exchange has taken yet. */
  private handOvers: AccountSettingsChange = {};
  /** The server's `settings_gen` as of the settings this device last fetched or wrote. */
  private settingsGen = 0;
  /** `settingsChanged`: when the last fetch it started began, and the one waiting for the window to pass. */
  private signalFetchedAt = -Infinity;
  private signalTimer: ReturnType<typeof setTimeout> | undefined;
  /** One exchange with the server at a time, and one write to the local store at a time. */
  private settingsExchange: Promise<void> = Promise.resolve();
  private settingsSaved: Promise<void> = Promise.resolve();
  private signedOut = false;
  private relogin: Promise<void> | null = null;
  /** `null` when there is nothing to tell. */
  readonly keyChange = new Writable<KeyChange | null>(null);
  /** One step of a key change at a time. */
  private keyWork: Promise<unknown> = Promise.resolve();
  private keyTimer: ReturnType<typeof setTimeout> | undefined;

  private constructor(
    readonly platform: Platform,
    /** The base URL the user typed or an invite named; the login message covers it. */
    readonly server: string,
    readonly handle: AccountHandle,
    private authPub: Uint8Array,
    private identityKeys: PublicIdentity,
    private inboxId: ListId | null,
  ) {}

  get identity(): PublicIdentity {
    return this.identityKeys;
  }

  /**
   * The Inbox: a private list made with the account (or with its current
   * identity), which the server won't delete. The server names it; the
   * list's verified log must show it is ours (`refreshLists`).
   */
  get inbox(): ListId {
    if (this.inboxId === null) throw new Error('the Inbox is not verified yet');
    return this.inboxId;
  }

  /**
   * Creates the account: keys and bundle in the vault, proof-of-work, and a
   * first login carrying the identity and the Inbox's genesis, which the
   * server creates together. Returns the 12 words to show once.
   *
   * The server is given keys only. A `name` goes into the sealed settings;
   * if the server can't be reached for that, the next `syncSettings` sends it.
   */
  static async signUp(platform: Platform, server: string, name = ''): Promise<{ account: Account; words: string[] }> {
    const { vault, transport } = platform;
    const s = await vault.startSignUp(server);
    let account: Account;
    let words: string[];
    try {
      // A refused sign-up spent its challenge: a retry starts from a new one.
      await retryRateLimited(async () => {
        const { nonce, pow_bits } = await data<{ nonce: string; pow_bits: number }>(
          transport.request('POST', '/v1/auth/challenge', { auth_pub: toBase64url(s.authPub) }),
        );
        const n = fromBase64url(nonce);
        return data<LoginResult>(
          transport.request('POST', '/v1/auth/login', {
            auth_pub: toBase64url(s.authPub),
            nonce,
            sig: toBase64url(await vault.signServerMessage(s.account, 'login', n)),
            device_id: toBase64url(await vault.deviceId(s.account)),
            identity_sign_pub: toBase64url(s.identity.signPub),
            identity_agree_pub: toBase64url(s.identity.agreePub),
            identity_bundle: toBase64url(s.bundle),
            identity_sig: toBase64url(await vault.signServerMessage(s.account, 'identity', n)),
            pow_nonce: toBase64url(await vault.solveSignUpPow(s.account, n, pow_bits)),
            ...entryFields('inbox', s.inbox.entry),
          }),
        );
      });
      ({ words } = await vault.confirmSignUp(s.account));
      await vault.applyLog(s.account, s.inbox.list, [s.inbox.entry]);
      account = new Account(platform, server, s.account, s.authPub, s.identity, s.inbox.list);
    } catch (e) {
      await vault.signOut(s.account);
      throw e;
    }
    // The account exists from here on, and the words must reach the user whatever happens to the name: one that
    // doesn't reach the server now is kept and sent later, and one that can't even be kept is set again in Settings.
    const named = cleanName(name);
    if (named !== '') {
      await account
        .keepSettings({ ...account.settings.value, name: named }, { name: named })
        .then(() => account.syncSettings())
        .catch(() => undefined);
    }
    return { account, words };
  }

  /** Sign-in on a new device. `null` for a typo in the words, caught before any request. */
  static async signIn(platform: Platform, server: string, words: string): Promise<Account | null> {
    const r = await platform.vault.signIn(server, words);
    if (r === null) return null;
    try {
      const login = await loginWith(platform, r.account, r.authPub);
      const b = await data<Bundle>(platform.transport.request('GET', '/v1/account/bundle'));
      const { identity } = await platform.vault.loadIdentity(r.account, b.bundle_gen, fromBase64url(b.identity_bundle));
      const account = new Account(platform, server, r.account, r.authPub, identity, null);
      await account.adoptInbox(login.inbox_id);
      // The settings carry the name, so a new device has both from the start.
      await account.syncSettings().catch(() => undefined);
      return account;
    } catch (e) {
      await platform.vault.signOut(r.account);
      throw e;
    }
  }

  /**
   * Startup: the accounts kept on this device, ready without the network.
   * One whose sign-in stopped before its Inbox was verified finishes that
   * first, which needs the network.
   */
  static async resume(platform: Platform): Promise<Account[]> {
    const accounts: Account[] = [];
    for (const s of await platform.vault.storedAccounts()) {
      const account = new Account(platform, s.server, s.account, s.authPub, s.identity, s.inbox);
      await account.loadSettings();
      if ((await platform.vault.pendingAccountKey(s.account)) !== null) account.keyChange.set('unconfirmed');
      else if ((await platform.storage.get(NEW_KEY_TABLE, s.account)) !== null) account.keyChange.set({ words: await account.showWords() });
      if (s.inbox === null) await account.adoptInbox((await account.request<{ inbox_id: ListId }>('GET', '/v1/account')).inbox_id);
      accounts.push(account);
    }
    return accounts;
  }

  /** Verifies the list the server names as our Inbox (the vault checks we own it alone) and keeps it. */
  private async adoptInbox(list: ListId): Promise<void> {
    await catchUp(this, list);
    await this.platform.vault.setInbox(this.handle, list);
    this.inboxId = list;
  }

  /**
   * A request with this account's session. On a 401 for a lost or expired
   * session it signs in again with the key in the vault and retries once.
   * A refused login fails the request (`loginRefused`): the key changed or
   * the account is gone, and the user signs in again with the words.
   */
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const send = () => this.platform.transport.request(method, path, body);
    try {
      return await retryRateLimited(async () => {
        let res = await send();
        if (res.status === 401) {
          await this.reauth();
          res = await send();
        }
        return data<T>(res);
      });
    } catch (e) {
      const update = updateNeeded(e);
      if (update !== null && this.update.value === null) this.update.set(update);
      throw e;
    }
  }

  /** Fetches and opens the Identity Bundle; a lower `bundle_gen` than seen becomes a warning. */
  async loadIdentity(): Promise<void> {
    // The bundle may be sealed under the pending key: `settleKey` reads it.
    if (this.keyChange.value === 'unconfirmed') return;
    const b = await this.request<Bundle>('GET', '/v1/account/bundle');
    const r = await this.platform.vault.loadIdentity(this.handle, b.bundle_gen, fromBase64url(b.identity_bundle));
    this.identityKeys = r.identity;
    this.warn(r.warnings);
  }

  /** Changes the name, or clears it with an empty one. A setting like the others: it works offline. */
  setName(name: string): Promise<void> {
    return this.changeSettings({ name: cleanName(name) });
  }

  /** Sets `settings`, and `name` from them. A name this app can't read (not a string) counts as none. */
  private show(settings: AccountSettings): void {
    this.settings.set(settings);
    this.name.set(typeof settings.name === 'string' ? cleanName(settings.name) : '');
  }

  /**
   * Changes settings on this device at once, so it works offline, and sends
   * the change in the background. One the server didn't take is sent by the
   * next `syncSettings`: a retry here, or the next connection or foreground.
   */
  async changeSettings(change: AccountSettingsChange): Promise<void> {
    await this.keepSettings({ ...this.settings.value, ...change }, { ...this.unsentSettings, ...change });
    this.sendSettings();
  }

  /**
   * Values this device kept itself before they followed the account. The
   * next exchange with the server gives each one to the account only if the
   * account has none: one it already has is kept, also when this device's
   * copy of the settings is older than the server's. Not kept: the caller
   * holds them until `settings` has the field, and offers them at each start.
   */
  handOver(values: AccountSettingsChange): Promise<void> {
    this.handOvers = { ...this.handOvers, ...values };
    return this.syncSettings();
  }

  /**
   * The server says the settings are now at `gen` (a `settings` frame):
   * fetches them when that is newer than what this device holds, at most
   * once every few seconds. The fetched blob is opened and checked as at any
   * other fetch; `gen` itself decides nothing.
   */
  settingsChanged(gen: number): void {
    if (!(gen > this.settingsGen) || this.signedOut || this.signalTimer !== undefined) return;
    const wait = this.signalFetchedAt + SETTINGS_SIGNAL_MS - Date.now();
    const fetch = () => {
      this.signalTimer = undefined;
      this.signalFetchedAt = Date.now();
      if (!this.signedOut) this.syncSettings().catch(() => undefined);
    };
    if (wait <= 0) fetch();
    else this.signalTimer = setTimeout(fetch, wait);
  }

  /** A connection can outlast a network blip, so this can't wait for the next one. */
  private sendSettings(): void {
    clearTimeout(this.settingsRetry);
    this.syncSettings().catch(() => {
      if (this.unsentSettings === null || this.signedOut) return;
      this.settingsRetry = setTimeout(() => this.sendSettings(), SETTINGS_RETRY_MS);
    });
  }

  /**
   * Brings this device and the server in line: takes the settings as the
   * server has them (another device may have changed them: this is when it
   * arrives, at a connection, a foreground or a `settings` frame), and sends
   * a change made here, and what `handOver` offers, on top of them. Needs
   * the server.
   */
  syncSettings(): Promise<void> {
    const run = this.settingsExchange.then(() => this.exchangeSettings());
    this.settingsExchange = run.catch(() => undefined);
    return run;
  }

  private async exchangeSettings(): Promise<void> {
    for (let lost = 0; ; lost++) {
      const r = await this.request<{ settings_sealed?: string | null; settings_gen?: number; new_devices?: { first_seen: string }[] }>(
        'GET',
        '/v1/account',
      );
      this.showNewDevices(r.new_devices ?? []);
      const gen = r.settings_gen ?? 0;
      // A blob that doesn't open is ignored, and replaced by the next change.
      const theirs = r.settings_sealed ? await this.openSettings(fromBase64url(r.settings_sealed)) : null;
      const unsent = this.unsentSettings;
      const offered = this.handOvers;
      const given = Object.fromEntries(
        Object.entries(offered).filter(([k, v]) => v !== undefined && theirs?.[k] === undefined && unsent?.[k as keyof AccountSettingsChange] === undefined),
      ) as AccountSettingsChange;
      if (unsent === null && Object.keys(given).length === 0) {
        if (this.handOvers === offered) this.handOvers = {};
        this.settingsGen = Math.max(this.settingsGen, gen);
        if (theirs !== null) await this.keepSettings(theirs, null);
        return;
      }
      // The server can't merge what it can't read: our change goes on top of what it has, fields we don't know included.
      const next = { ...(theirs ?? { v: SETTINGS_VERSION }), ...given, ...unsent };
      const sealed = await this.platform.vault.sealAccountSettings(this.handle, JSON.stringify(next));
      let written: number;
      try {
        ({ settings_gen: written } = await this.request<{ settings_gen: number }>('PUT', '/v1/account/settings', {
          settings_sealed: toBase64url(sealed),
          settings_gen: gen,
        }));
      } catch (e) {
        // Another device wrote first (a stale `settings_gen`): fetch its settings and reapply ours.
        if (e instanceof ApiError && e.status === 409 && lost < SETTINGS_RETRIES) continue;
        throw e;
      }
      if (this.handOvers === offered) this.handOvers = {};
      // A change made while this one was on its way stays unsent, for the exchange it queued.
      if (this.unsentSettings === unsent) {
        this.settingsGen = Math.max(this.settingsGen, written);
        await this.keepSettings(next, null);
      }
      return;
    }
  }

  /** Startup: the settings and the unsent change as this device kept them. */
  private async loadSettings(): Promise<void> {
    const { storage } = this.platform;
    const settings = await storage.get(SETTINGS_TABLE, this.handle);
    const kept = settings === null ? null : await this.openSettings(settings);
    if (kept !== null) this.show(kept);
    const unsent = await storage.get(UNSENT_SETTINGS_TABLE, this.handle);
    if (unsent !== null) this.unsentSettings = await this.openSettings(unsent, {});
  }

  /** `null` for a blob that isn't ours, was changed, or isn't a JSON object. */
  private async openSettings(sealed: Uint8Array): Promise<AccountSettings | null>;
  private async openSettings(sealed: Uint8Array, base: AccountSettingsChange): Promise<AccountSettingsChange | null>;
  private async openSettings(sealed: Uint8Array, base: object = { v: SETTINGS_VERSION }): Promise<object | null> {
    try {
      const json: unknown = JSON.parse(await this.platform.vault.openAccountSettings(this.handle, sealed));
      return typeof json === 'object' && json !== null && !Array.isArray(json) ? { ...base, ...json } : null;
    } catch {
      return null;
    }
  }

  /** Takes effect at once; the local store follows, its writes in order so the last state is the one kept. */
  private keepSettings(settings: AccountSettings, unsent: AccountSettingsChange | null): Promise<void> {
    this.show(settings);
    this.unsentSettings = unsent;
    this.settingsSaved = this.settingsSaved.catch(() => undefined).then(() => this.saveSettings());
    return this.settingsSaved;
  }

  private async saveSettings(): Promise<void> {
    if (this.signedOut) return;
    const { vault, storage } = this.platform;
    const settings = await vault.sealAccountSettings(this.handle, JSON.stringify(this.settings.value));
    const unsent = this.unsentSettings === null ? null : await vault.sealAccountSettings(this.handle, JSON.stringify(this.unsentSettings));
    await storage.tx(async (tx) => {
      await tx.put(SETTINGS_TABLE, this.handle, settings);
      if (unsent === null) await tx.delete(UNSENT_SETTINGS_TABLE, this.handle);
      else await tx.put(UNSENT_SETTINGS_TABLE, this.handle, unsent);
    });
  }

  /** Adds to `warnings`, once per kind and list: a server that keeps misbehaving is found again at every check. */
  warn(warnings: VaultWarning[]): void {
    const list = (w: VaultWarning) => ('list' in w ? w.list : undefined);
    for (const w of warnings) {
      if (this.warnings.value.some((have) => have.kind === w.kind && list(have) === list(w))) continue;
      this.warnings.set([...this.warnings.value, w]);
    }
  }

  /** Adds to `notices`: what others did in our lists' logs since this device last looked. */
  notice(events: LogEvent[]): void {
    const me = toBase64url(this.identity.signPub);
    const news = events.filter((e) => e.kind === 'rotated' || toBase64url(e.member) !== me);
    if (news.length > 0) this.notices.set([...this.notices.value, ...news]);
  }

  /** Adds to `notices`: the server no longer has our Inbox. It stays, and so do its changes. */
  inboxLost(): void {
    this.notices.set([...this.notices.value, { kind: 'inbox-lost' }]);
  }

  /** Adds to `notices`: a list made on this device that the server refused for the account's list limit, now read-only here. */
  noRoom(list: ListId, name: string, limit: number): void {
    this.notices.set([...this.notices.value, { kind: 'no-room', list, name, limit }]);
  }

  /** Adds to `notices`: a list someone else owns that the server no longer lists for us, deleted or we were removed. */
  lostAccess(list: ListId, name: string): void {
    this.notices.set([...this.notices.value, { kind: 'lost-access', list, name }]);
  }

  private showNewDevices(all: { first_seen: string }[]): void {
    const devices = all.filter((d) => Date.parse(d.first_seen) > this.dismissedUntil);
    this.newDevicesUntil = devices.at(-1)?.first_seen ?? null;
    this.newDevices.set(devices.map((d) => new Date(d.first_seen)));
  }

  /** The user has seen the new-device notice: the server won't show these to this device again. A device that signed in since still comes. */
  async dismissNewDevices(): Promise<void> {
    const until = this.newDevicesUntil;
    if (until === null) return;
    this.dismissedUntil = Math.max(this.dismissedUntil, Date.parse(until));
    this.newDevices.set([]);
    this.newDevicesUntil = null;
    await this.request('POST', '/v1/account/devices/seen', { until });
  }

  showWords(): Promise<string[]> {
    return this.platform.vault.showWords(this.handle);
  }

  /**
   * E2EE §9.2. The server revokes every other session. Returns the new words, which `keyChange` holds until
   * `keyChangeSeen`. When it is unclear whether the server took the key, it is checked once at once, and then by
   * `settleKey`. Called again before that is settled, it settles it or sends the same key again.
   */
  changeAccountKey(): Promise<string[]> {
    return this.keyStep(async () => {
      const before = await this.settle();
      if (before === 'taken') return this.showWords();
      const { vault } = this.platform;
      let nonce: Uint8Array;
      let r: Awaited<ReturnType<typeof vault.changeAccountKey>>;
      try {
        // Before the key is saved: without a connection nothing has changed. A fresh challenge also ends an earlier one.
        nonce = await this.challenge();
        r = await vault.changeAccountKey(this.handle);
      } catch (e) {
        if (before === 'kept') this.keyChange.set('kept');
        throw e;
      }
      // Said of an earlier change: from here on the old words may stop working.
      if (this.keyChange.value === 'kept') this.keyChange.set(null);
      try {
        await answered(
          this.request('POST', '/v1/account/rekey', {
            nonce: toBase64url(nonce),
            sig: toBase64url(await vault.signServerMessage(this.handle, 'rekey', nonce)),
            new_auth_pub: toBase64url(r.authPub),
            new_bundle: toBase64url(r.bundle),
            bundle_gen: r.bundleGen - 1,
          }),
        );
        return await this.adoptKey(r);
      } catch (e) {
        // Whatever went wrong, the server may have taken the key.
        this.keyChange.set('unconfirmed');
        const after = await this.settle().catch(() => 'open');
        if (after === 'taken') return this.showWords();
        if (after === 'kept') this.keyChange.set('kept');
        throw e;
      }
    });
  }

  /** Finds out whether the server took a new key it never confirmed. One check; the sync calls it at each connection. */
  async settleKey(): Promise<void> {
    if (this.keyChange.value === 'unconfirmed') await this.settleStep(true);
  }

  private settleStep(again: boolean): Promise<void> {
    return this.keyStep(async () => {
      if ((await this.settle(again)) === 'kept') this.keyChange.set('kept');
    });
  }

  /** The user has written the new words down, or read that the old ones still work. */
  async keyChangeSeen(): Promise<void> {
    if (this.keyChange.value === 'unconfirmed') return;
    this.keyChange.set(null);
    await this.platform.storage.delete(NEW_KEY_TABLE, this.handle);
  }

  private keyStep<T>(step: () => Promise<T>): Promise<T> {
    const run = this.keyWork.then(step);
    this.keyWork = run.catch(() => undefined);
    return run;
  }

  /**
   * One look at the bundle decides: sealed under the pending key, the server took it. Still the old one, the request
   * may be on its way, so the key is kept until the server can no longer take it; then it goes, after a last look.
   * `again`: left unsettled, also by a check that fails, one timer looks once more. The timer's own look sets no other.
   * The caller tells the user of `kept`, unless it is about to send a new key.
   */
  private async settle(again = true): Promise<'none' | 'taken' | 'kept' | 'open'> {
    const { vault } = this.platform;
    const next = await vault.pendingAccountKey(this.handle);
    if (next === null || this.signedOut) return 'none';
    // Absolute, so a clock set back can't keep it open: the challenge below is what makes removing the key safe.
    const age = Math.abs(Date.now() - next.sentAt);
    clearTimeout(this.keyTimer);
    // A second past it, so an early timer doesn't find it still too young.
    const wait = age < KEY_SETTLES_MS ? KEY_SETTLES_MS - age + 1000 : KEY_SETTLES_MS;
    if (again) this.keyTimer = setTimeout(() => void this.settleStep(false).catch(() => undefined), wait);
    const look = async (): Promise<'taken' | 'old' | 'other'> => {
      const b = await answered(this.request<Bundle>('GET', '/v1/account/bundle'));
      if (await vault.accountKeyTaken(this.handle, b.bundle_gen, fromBase64url(b.identity_bundle))) return 'taken';
      return b.bundle_gen < next.bundleGen ? 'old' : 'other';
    };
    let seen = await look();
    if (seen === 'old') {
      if (age < KEY_SETTLES_MS) return 'open';
      // The server keeps one rekey challenge per account: a new one ends the old, and any request signed over it.
      await this.challenge();
      seen = await look();
    }
    if (seen === 'taken') {
      await this.adoptKey(next);
      return 'taken';
    }
    // A bundle that is neither the old one nor ours proves nothing: the key stays.
    if (seen === 'other') return 'open';
    await vault.discardAccountKey(this.handle);
    clearTimeout(this.keyTimer);
    return 'kept';
  }

  /** The server took the pending key. */
  private async adoptKey(next: { authPub: Uint8Array }): Promise<string[]> {
    // First, so the words are shown at the next start if the app closes here. The key matters more than the note.
    await this.platform.storage.put(NEW_KEY_TABLE, this.handle, new Uint8Array([1])).catch(() => undefined);
    const { words } = await this.platform.vault.commitAccountKey(this.handle);
    clearTimeout(this.keyTimer);
    this.authPub = next.authPub;
    this.keyChange.set({ words });
    return words;
  }

  /** Deletes the account on the server with the lists it owns, and ends its every session (E2EE §8.4). Refused (`account_has_lists`) while it is a member of someone else's list. */
  async delete(): Promise<void> {
    await this.request('DELETE', '/v1/account');
  }

  /** Ends the session on the server (best effort) and forgets the account in the vault. */
  async signOut(): Promise<void> {
    await this.platform.transport.request('POST', '/v1/auth/logout').catch(() => undefined);
    this.signedOut = true;
    clearTimeout(this.signalTimer);
    clearTimeout(this.settingsRetry);
    clearTimeout(this.keyTimer);
    await this.settingsSaved.catch(() => undefined);
    await this.platform.storage.delete(SETTINGS_TABLE, this.handle);
    await this.platform.storage.delete(UNSENT_SETTINGS_TABLE, this.handle);
    await this.platform.storage.delete(NEW_KEY_TABLE, this.handle);
    await this.platform.vault.signOut(this.handle);
  }

  private async challenge(): Promise<Uint8Array> {
    const { nonce } = await answered(this.request<{ nonce: string }>('POST', '/v1/account/rekey/challenge'));
    return fromBase64url(nonce);
  }

  /**
   * One login at a time, however many requests hit a 401 together. A refusal
   * is tried once more: a stale challenge is refused the same way, and a
   * server restart loses them, but only a refused key is refused twice.
   * With a new account key pending, a refused old key means the server may
   * have taken the new one: that is tried the same way before giving up.
   */
  private reauth(): Promise<void> {
    const { vault } = this.platform;
    const twice = (login: () => Promise<LoginResult>) =>
      login().catch((e: unknown) => {
        if (loginRefused(e)) return login();
        throw e;
      });
    const tried = this.authPub;
    this.relogin ??= twice(() => loginWith(this.platform, this.handle, tried))
      .catch(async (e: unknown) => {
        if (!loginRefused(e)) throw e;
        const next = await vault.pendingAccountKey(this.handle);
        // Settled while this login was on its way: the old key was refused, but the new one is ours now.
        if (next === null && this.authPub !== tried) return twice(() => loginWith(this.platform, this.handle, this.authPub));
        if (next === null) throw e;
        return twice(() => loginWith(this.platform, this.handle, next.authPub, (nonce) => vault.signPendingLogin(this.handle, nonce)));
      })
      .then(() => undefined)
      .finally(() => (this.relogin = null));
    return this.relogin;
  }
}

/** Fails after `KEY_ANSWER_MS`: a dead connection must not hold up a key change, or the check after it. */
function answered<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('network: no answer')), KEY_ANSWER_MS)));
  return Promise.race([request, late]).finally(() => clearTimeout(timer));
}

/** A signed log entry as request fields: `<prefix>_entry` and `<prefix>_sig`. */
function entryFields(prefix: string, e: SignedEntry): Record<string, string> {
  return { [`${prefix}_entry`]: toBase64url(e.raw), [`${prefix}_sig`]: toBase64url(e.sig) };
}

/** The server refused the login: the only failure that means this device is signed out. */
export function loginRefused(e: unknown): boolean {
  return e instanceof ApiError && e.code === 'invalid_credentials';
}

function loginWith(
  platform: Platform,
  account: AccountHandle,
  authPub: Uint8Array,
  sign = (nonce: Uint8Array) => platform.vault.signServerMessage(account, 'login', nonce),
): Promise<LoginResult> {
  const auth_pub = toBase64url(authPub);
  return retryRateLimited(async () => {
    const { nonce } = await data<{ nonce: string }>(platform.transport.request('POST', '/v1/auth/challenge', { auth_pub }));
    const sig = await sign(fromBase64url(nonce));
    const device_id = toBase64url(await platform.vault.deviceId(account));
    return data<LoginResult>(platform.transport.request('POST', '/v1/auth/login', { auth_pub, nonce, sig: toBase64url(sig), device_id }));
  });
}

type Response = { status: number; headers?: Record<string, string>; body: unknown };

/** The `data` of a 2xx answer; anything else throws an `ApiError`. */
async function data<T>(res: Promise<Response> | Response): Promise<T> {
  const r = await res;
  const header = r.headers?.['runer-protocol'];
  // Neither the header nor the API's envelope: not a runer server's answer but something in between (a proxy's
  // page while the server restarts, a captive portal). A network problem, tried again like one.
  if (header === undefined && !isEnvelope(r.body)) throw new Error(`network: HTTP ${r.status} from something in front of the server`);
  // A server from before levels sends no header and speaks level 1.
  const level = Number(header ?? 1);
  if (level < PROTOCOL_LEVEL) throw new ApiError(r.status, 'server_too_old', `the server speaks protocol level ${level}, this app ${PROTOCOL_LEVEL}`);
  if (r.status >= 200 && r.status < 300) return (r.body as { data: T }).data;
  throw apiError(r);
}

/** `{ data }` or `{ error: { code } }`, as every API answer is (API reference: Conventions). */
function isEnvelope(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const err = (body as { error?: unknown }).error;
  return 'data' in body || (typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string');
}

/** A non-2xx answer as an `ApiError`, with a plan limit's `limit` and a `429`'s `Retry-After`. */
export function apiError({ status, headers, body }: Response): ApiError {
  const err = (body as { error?: { code?: string; message?: string; limit?: number } } | undefined)?.error;
  const retryAfter = Number(headers?.['retry-after']);
  const retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined;
  return new ApiError(status, err?.code ?? 'unknown', err?.message ?? `HTTP ${status}`, err?.limit, retryAfterMs);
}
