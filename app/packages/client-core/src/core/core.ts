/**
 * The `ClientCore` facade: one object per signed-in
 * account, which is all the UI talks to. It owns the account and its sync
 * engine, and turns them into `Readable`s: the lists, Today, My tasks, the
 * connection and the security warnings.
 *
 * The `Platform` is per server: its transport holds that server's base URL
 * and cookie. The shell builds it from the server the user typed (or an
 * invite named) and passes the same URL here, for the login message.
 */

import { Account, type KeyChange, type Notice } from '../account/account.js';
import { toBase64url } from '../base64url.js';
import type { AddOptions, AddTaskOptions, Ticked } from '../list/doc.js';
import type { ListSnapshot } from '../list/item.js';
import { logReason } from '../log-reason.js';
import { moveItem } from '../list/move.js';
import type { Platform, WidgetSnapshot } from '../platform/index.js';
import { InviteError, openInvite, type OpenedInvite } from '../invite/join.js';
import { parseInviteLink } from '../invite/link.js';
import type { ListId, ListState, PublicIdentity, VaultWarning } from '../platform/vault.js';
import { Writable, type Readable } from '../readable.js';
import { planReminders } from '../reminders/plan.js';
import { searchLists, type SearchHit } from '../search/search.js';
import { addMember, createInvite, removeMember, revokeInvite, type CreatedInvite } from '../sync/members.js';
import { Sync, type ConnectionState, type SyncOptions, type Unsent } from '../sync/sync.js';
import { addDays, localDateString } from '../views/dates.js';
import { inOrder, myTasksView, openTaskCount, todayView, type MyTasks, type TaskRef } from '../views/views.js';

export interface ClientCoreOptions {
  sync?: SyncOptions;
  /** The clock for Today, My tasks and reminders; a test seam. */
  now?: () => Date;
  /** The UI's words for notifications: the generic title (privacy setting) and the Inbox's name, also the widget's. */
  reminderText?: { generic: string; inbox: string };
  /** Empties the device's log, the last step of a sign-out. */
  clearLog?: () => Promise<void>;
}

/** The account's preferences as the UI sees them, the same on every device (`AccountSettings`). */
export interface Settings {
  /** Notifications show the task title and list name (default), or only a generic text. */
  reminderTitles: boolean;
  /** The home screen widget shows task titles (default), or only how many tasks are due. */
  widgetTitles: boolean;
  /** Times shown on a 12- or 24-hour clock; unset follows the device's language. */
  clock?: '12h' | '24h';
  /** The color theme, by name, as the account has it; unset until one is chosen. The UI ignores one it doesn't know (a newer app's). */
  theme?: string;
}

/** The privacy settings as this device kept them before they followed the account, until the account has them. */
type DeviceSettings = Partial<Pick<Settings, 'reminderTitles' | 'widgetTitles'>>;
/** What `SETTINGS_TABLE` holds: the permission state the reminder hint was dismissed at, and `DeviceSettings` until handed over. */
type StoredDevice = DeviceSettings & { reminderHintDismissed?: Permission };

export type Permission = 'granted' | 'denied' | 'prompt';
/** Why reminders can't show on this device: the OS hasn't asked yet (`prompt`), or notifications are off in its settings (`denied`). */
export type ReminderHint = 'prompt' | 'denied';

const DEFAULT_SETTINGS: Settings = { reminderTitles: true, widgetTitles: true };
/** `LocalStore` table, keyed by the account's vault handle; JSON `StoredDevice`. Not secret: display preferences. */
const SETTINGS_TABLE = 'settings';
/** The Inbox document's view order for Today and My tasks (`ListDoc.viewOrder`). */
const TASK_ORDER = 'tasks';

/** Security warnings the UI must show until they clear. All but `invite-already-used` come from the vault. */
export type SecurityWarning = VaultWarning | { kind: 'invite-already-used' };

export interface ListSummary {
  id: ListId;
  /** Empty for the Inbox, which has no name of its own; the UI names it. */
  name: string;
  inbox: boolean;
  openTasks: number;
  /** Ticked-off tasks, for the list's progress. */
  doneTasks: number;
  role: 'owner' | 'member';
  /** Everyone in the list, the owner first, from the verified log. */
  members: PublicIdentity[];
  /** More than one member. */
  shared: boolean;
  /** The server no longer has our list: ask whether to `keep` or `discard` it. Read-only until then. */
  lost: boolean;
  /** No edit or move lands here (`ListDoc.readOnly`): `lost`, no room for it, or this app is too old for it. */
  readOnly: boolean;
  /** What members are called in this list, by member id; a member with no name isn't in it. */
  names: Record<string, string>;
}

/** The members' names: each one's account name, which their own app wrote into the list (`ClientCore.shareName`). */
export function memberNames(people: Record<string, string> = {}, state: ListState | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of state?.members ?? []) {
    const id = toBase64url(m.signPub);
    if (people[id] !== undefined) out[id] = people[id];
  }
  return out;
}

/** Link invites, from the joiner's side (E2EE §6.1). */
export interface InviteApi {
  /** Reads an invite link for this account's server: what its package says, for the Join screen, and `join()`. */
  open(link: string): Promise<JoinableInvite>;
}

export interface JoinableInvite extends OpenedInvite {
  /** Joins and starts syncing the list. Rejects with an `InviteError`. */
  join(): Promise<ListId>;
}

/** One list: its document operations and, from the verified log, who is in it. */
export interface ListHandle {
  readonly id: ListId;
  readonly inbox: boolean;
  readonly role: 'owner' | 'member';
  readonly members: PublicIdentity[];
  /** `ListSummary.names` when the handle was made. */
  readonly names: Record<string, string>;
  /** The list's name and items, on every change, local or remote. */
  readonly content: Readable<ListSnapshot>;

  setName(name: string): void;
  addTask(title: string, opts?: AddTaskOptions): string;
  addNote(text: string, opts?: AddOptions): string;
  /** The mutators below return false when the item no longer exists (e.g. removed by a sync). */
  setTitle(id: string, title: string): boolean;
  setBody(id: string, body: string | null): boolean;
  /** For a repeating task, moves it to its next date instead (`ListDoc.toggleDone`). */
  toggleDone(id: string, done?: boolean): Ticked | false;
  setDue(id: string, due: string | null): boolean;
  setRepeat(id: string, rule: string | null): boolean;
  setReminder(id: string, at: number | null): boolean;
  assign(id: string, assignee: string | null): boolean;
  move(id: string, toIndex: number): boolean;
  remove(id: string): boolean;
  /** Moves an item to another list, keeping its id (list/move.ts). False, and nothing changes, if either list is read-only or gone. */
  moveToList(id: string, target: ListId, index?: number): boolean;
  /** Owner only; the server refuses the Inbox. */
  delete(): Promise<void>;
  /** For a `lost` list: back to the server, or a new private list if it was ever shared. Returns its id, which is new for a copy. */
  keep(): Promise<ListId>;
  /** For a `lost` list: removes it from this device. */
  discard(): Promise<void>;

  // Sharing. The owner-only ones are refused for members, by the vault and the server.
  /** Link invites still open, from the verified log (expired ones too, until the owner's app rotates). */
  readonly openInvites: { invitePub: Uint8Array; expires: number }[];
  /** Owner: adds one of `knownContacts()` (E2EE §6.3). */
  addMember(signPub: Uint8Array): Promise<void>;
  /** Owner: removes a member with a new key; they keep what they have already seen (E2EE §8.1). */
  removeMember(signPub: Uint8Array): Promise<void>;
  /** Owner: a single-use link, by default for 48 hours. Send it over a channel the server doesn't see. */
  createInvite(opts?: { ttlMs?: number }): Promise<CreatedInvite>;
  /** Owner: closes a link invite and rotates the list key it carried. */
  revokeInvite(invitePub: Uint8Array): Promise<void>;
  /** Any member but the owner: leaves and forgets the list here. */
  leave(): Promise<void>;
}

export class ClientCore {
  readonly invites: InviteApi;
  private readonly summaries = new Writable<ListSummary[]>([]);
  private readonly todayRefs = new Writable<TaskRef[]>([]);
  private readonly day: Writable<string>;
  private readonly mine = new Writable<MyTasks>({ today: [], upcoming: [], planned: [] });
  private readonly states = new Map<ListId, ListState>();
  private readonly now: () => Date;
  private readonly unhook: (() => void)[] = [];
  private readonly prefs = new Writable<Settings>(DEFAULT_SETTINGS);
  private device: DeviceSettings = {};
  private midnight: ReturnType<typeof setTimeout> | undefined;
  private statesQueued = false;
  private remindersQueued = false;
  private closed = false;
  /** `begin` has loaded the lists: a settings change may reschedule reminders from here on. */
  private started = false;
  /** What the OS was last given, so an edit that changes no reminder doesn't reach it. */
  private scheduled = '';
  /** The notification permission last read from the OS. */
  private readonly permission = new Writable<Permission | undefined>(undefined);
  /** Reminders in the last plan, for the hint. */
  private upcoming = 0;
  /** `StoredDevice.reminderHintDismissed`. */
  private hintDismissed: Permission | undefined;
  private readonly hint = new Writable<ReminderHint | null>(null);
  private asking = false;
  /** The last hand-over to the OS, for a wake to wait on. */
  private reminding: Promise<void> = Promise.resolve();
  /** What the widget was last given, and the last hand-over. */
  private widgetKey = '';
  private widgeting: Promise<void> = Promise.resolve();
  private widgetTheme: string | undefined;

  private constructor(
    private readonly account: Account,
    private readonly sync: Sync,
    private readonly opts: ClientCoreOptions,
  ) {
    this.now = opts.now ?? (() => new Date());
    this.day = new Writable(localDateString(this.now()));
    this.invites = { open: (link) => this.openInvite(link) };
  }

  /** Creates an account on `server`; `name` is optional (empty for none). Show `accountKeyWords` once (Welcome → create account). */
  static async signUp(platform: Platform, server: string, name = '', opts: ClientCoreOptions = {}): Promise<{ core: ClientCore; accountKeyWords: string[] }> {
    const { account, words } = await Account.signUp(platform, server, name);
    opts.sync?.log?.('app: signed up');
    return { core: await ClientCore.start(account, opts), accountKeyWords: words };
  }

  /** Signs in on a new device. `null` for a typo in the words, caught before any request. */
  static async signIn(platform: Platform, server: string, words: string[], opts: ClientCoreOptions = {}): Promise<ClientCore | null> {
    const account = await Account.signIn(platform, server, words.join(' '));
    if (account === null) return null;
    opts.sync?.log?.('app: signed in');
    return ClientCore.start(account, opts, true);
  }

  /** Startup: the accounts kept on this device, rendered from the cache and syncing. Empty means Welcome. */
  static async resume(platform: Platform, opts: ClientCoreOptions = {}): Promise<ClientCore[]> {
    const cores: ClientCore[] = [];
    for (const account of await Account.resume(platform)) {
      const core = await ClientCore.start(account, opts);
      cores.push(core);
      // Picks up a newer identity, and warns if the server serves an older bundle than this device has seen (E2EE §3.3).
      void account.loadIdentity().catch(() => undefined);
      // Settings changed on another device reach this one here, and a change made here that the server hasn't taken is sent.
      // The name is one of them: a rename elsewhere arrives here, and goes on to the lists (`begin`).
      void account.syncSettings().catch(() => undefined);
    }
    return cores;
  }

  private static async start(account: Account, opts: ClientCoreOptions, newDevice = false): Promise<ClientCore> {
    const core = new ClientCore(account, new Sync(account, opts.sync), opts);
    core.sync.fetching.set(newDevice);
    await core.begin();
    return core;
  }

  private async begin(): Promise<void> {
    const stored = await this.account.platform.storage.get(SETTINGS_TABLE, this.account.handle);
    if (stored !== null) {
      const { clock, reminderHintDismissed, reminderTitles, widgetTitles } = JSON.parse(new TextDecoder().decode(stored)) as Partial<Settings & StoredDevice>;
      this.device = {
        ...(typeof reminderTitles === 'boolean' ? { reminderTitles } : {}),
        ...(typeof widgetTitles === 'boolean' ? { widgetTitles } : {}),
      };
      this.hintDismissed = reminderHintDismissed;
      // The clock was kept here before it followed the account: hand it over once.
      if (clock !== undefined) {
        await this.storeDevice();
        if (this.account.settings.value.clock === undefined) await this.account.changeSettings({ clock });
      }
      // So were the privacy settings: offered to an account that has none, and kept here until the account has them.
      if (Object.keys(this.device).length > 0) this.account.handOver(this.device).catch(() => undefined);
    }
    this.unhook.push(this.account.settings.subscribe(() => this.showSettings()));
    // A name that changes while the app runs came from the user or, through the settings, from another device: either way it is the newest.
    this.unhook.push(this.account.name.subscribe(() => this.shareName(true)));
    this.unhook.push(
      this.sync.onChange((list) => {
        if (list === null) this.refreshStates();
        else {
          // A list's content has arrived: a name still missing from it can be filled in now.
          this.shareName(false);
          this.recompute();
        }
      }),
    );
    // Before the first plan, so its log line has the permission.
    this.checkPermission();
    await this.sync.start();
    await this.sync.track(this.account.inbox);
    await this.loadStates();
    this.started = true;
    this.scheduleMidnight();
    this.unhook.push(this.account.platform.lifecycle.onWake(() => this.wake()));
    // The OS's settings can change while the app is away, and so can the date.
    this.unhook.push(
      this.account.platform.lifecycle.onForeground(() => {
        this.checkDate();
        this.checkPermission();
      }),
    );
  }

  // --- account ---------------------------------------------------------

  /** The API base URL this account signs in to. */
  get server(): string {
    return this.account.server;
  }

  /** Our `identity_sign_pub`, base64url: what `assignee` holds for us. */
  get me(): string {
    return toBase64url(this.account.identity.signPub);
  }

  /** What the user is called; the others in a shared list see it. Empty for none: a name is optional. */
  get name(): Readable<string> {
    return this.account.name;
  }

  /**
   * Changes the name, here and in every list we share; an empty one clears
   * it. Works offline, like the other account settings: the other devices
   * have it as soon as they hear of it.
   */
  setName(name: string): Promise<void> {
    return this.account.setName(name);
  }

  /**
   * Writes our name into the lists we share, where the others read it.
   * Only where nothing was written yet, unless
   * `overwrite`: then the name just came from the user or another device
   * and replaces an older one, and an empty name clears it. A device that
   * hasn't heard of a change yet mustn't write the old name back, which is
   * why a cleared name stays in the list as empty (`ListDoc.setPerson`).
   * For the same reason a missing name is only filled in once the list's
   * content has arrived: before that, "nothing written" is not known yet.
   */
  private shareName(overwrite: boolean): void {
    const name = this.account.name.value;
    for (const [id, state] of this.states) {
      const doc = this.sync.doc(id);
      if (doc === undefined || state.members.length < 2 || !state.members.some((m) => toBase64url(m.signPub) === this.me)) continue;
      const have = doc.person(this.me);
      if (overwrite ? (have ?? '') !== name : have === undefined && name !== '' && this.sync.hasContent(id)) doc.setPerson(this.me, name);
    }
  }

  /** What signing out would lose for good, after a few seconds for what can still go out (`Sync.unsent`). */
  unsent(sending?: () => void): Promise<Unsent | null> {
    return this.sync.unsent(sending);
  }

  /** Stops syncing and forgets the account and its content on this device. */
  async signOut(): Promise<void> {
    this.close();
    try {
      await this.sync.signOut();
      await this.account.platform.storage.delete(SETTINGS_TABLE, this.account.handle);
      await this.account.platform.notifications.replaceAll([]);
      await this.account.platform.widget?.save(null);
    } finally {
      await this.opts.clearLog?.();
      this.log('app: signed out');
    }
  }

  /**
   * Deletes the account for good (E2EE §8.4): it leaves the lists of
   * others, which the server can't do for it, and the server then deletes
   * the account with the lists it owns, for everyone in them; this device is
   * cleared as on sign-out. Needs the server. Stopped halfway, the account
   * is still there and this can be run again.
   */
  async deleteAccount(): Promise<void> {
    for (const [id, state] of [...this.states]) if (!this.isOwner(state)) await this.sync.leaveList(id);
    await this.account.delete();
    await this.signOut();
  }

  // --- settings and notifications ---------------------------------------

  get settings(): Readable<Settings> {
    return this.prefs;
  }

  /** The privacy setting for notifications, for every device of the account; reschedules here at once. Works offline. */
  async setReminderTitles(show: boolean): Promise<void> {
    await this.account.changeSettings({ reminderTitles: show });
  }

  /** Whether this device has a home screen widget, which `setWidgetTitles` is for. */
  get hasWidget(): boolean {
    return this.account.platform.widget !== undefined;
  }

  /** The privacy setting for the home screen widget, for every device of the account; applies here at once. Works offline. */
  async setWidgetTitles(show: boolean): Promise<void> {
    await this.account.changeSettings({ widgetTitles: show });
  }

  /** The color theme, for every device of the account. The UI applies it and keeps its own copy for the first paint. Works offline. */
  async setTheme(theme: string): Promise<void> {
    await this.account.changeSettings({ theme });
  }

  /** The theme this device used before it followed the account: given to an account that has none, once the server is reached. */
  handOverTheme(theme: string): void {
    this.account.handOver({ theme }).catch(() => undefined);
  }

  /** The theme the UI shows: the widget takes its accent color. */
  setWidgetTheme(theme: string): void {
    this.widgetTheme = theme;
    this.saveWidget();
  }

  /** For every device of the account: here at once, on the others as soon as they hear of it. Works offline; sent when the server is reached. */
  async setClock(clock: '12h' | '24h'): Promise<void> {
    await this.account.changeSettings({ clock });
  }

  private storeDevice(): Promise<void> {
    const stored: StoredDevice = this.hintDismissed === undefined ? this.device : { ...this.device, reminderHintDismissed: this.hintDismissed };
    return this.account.platform.storage.put(SETTINGS_TABLE, this.account.handle, new TextEncoder().encode(JSON.stringify(stored)));
  }

  /**
   * `settings` from the account's, falling back on what this device kept
   * before they followed the account, then on the defaults. A value this app
   * can't read (a newer app's clock, a theme that isn't a name) counts as
   * unset. A change, here or from another device, takes effect at once.
   */
  private showSettings(): void {
    const { clock, theme, reminderTitles, widgetTitles } = this.account.settings.value;
    const before = this.prefs.value;
    const next: Settings = {
      reminderTitles: typeof reminderTitles === 'boolean' ? reminderTitles : (this.device.reminderTitles ?? DEFAULT_SETTINGS.reminderTitles),
      widgetTitles: typeof widgetTitles === 'boolean' ? widgetTitles : (this.device.widgetTitles ?? DEFAULT_SETTINGS.widgetTitles),
      ...(clock === '12h' || clock === '24h' ? { clock } : {}),
      ...(typeof theme === 'string' && theme !== '' ? { theme } : {}),
    };
    this.prefs.set(next);
    this.forgetHandedOver(typeof reminderTitles === 'boolean', typeof widgetTitles === 'boolean');
    if (next.reminderTitles !== before.reminderTitles && this.started) this.queueReminders();
    this.saveWidget();
  }

  /** The account has a value now: this device's old copy goes. */
  private forgetHandedOver(reminderTitles: boolean, widgetTitles: boolean): void {
    const next: DeviceSettings = { ...this.device };
    if (reminderTitles) delete next.reminderTitles;
    if (widgetTitles) delete next.widgetTitles;
    if (Object.keys(next).length === Object.keys(this.device).length) return;
    this.device = next;
    if (!this.closed) this.storeDevice().catch(() => undefined);
  }

  notificationPermission(): Promise<Permission> {
    return this.account.platform.notifications.permission().then(this.notePermission);
  }

  requestNotificationPermission(): Promise<Permission> {
    return this.account.platform.notifications.requestPermission().then(this.notePermission);
  }

  /** The notification permission as last read; undefined until it has been. It is read again on every return to the foreground. */
  get notifications(): Readable<Permission | undefined> {
    return this.permission;
  }

  /** Opens the app's page in the OS's settings, where notifications are turned on again (iOS). */
  openNotificationSettings(): Promise<void> {
    return this.account.platform.notifications.openSettings();
  }

  /**
   * Set while this phone has upcoming reminders the OS won't show: the
   * permission isn't `granted`. With `denied` the user can dismiss it, on
   * this device; it comes back once the permission has changed.
   */
  get reminderHint(): Readable<ReminderHint | null> {
    return this.hint;
  }

  async dismissReminderHint(): Promise<void> {
    if (this.permission.value !== 'denied') return;
    this.hintDismissed = 'denied';
    this.showHint();
    await this.storeDevice();
  }

  /** Reminders are the OS's to show on a phone; on desktop the app shows them itself. */
  private get phone(): boolean {
    const { kind } = this.account.platform.info;
    return kind === 'ios' || kind === 'android';
  }

  /** Logged when it changes. On desktop the notification plugin always says `granted`, whatever the OS has. */
  private readonly notePermission = (state: Permission) => {
    const before = this.permission.value;
    if (state === before) return state;
    this.log(`reminders: permission ${state}${this.account.platform.info.kind === 'desktop' ? ' (unverified on desktop)' : ''}`);
    this.permission.set(state);
    // What the OS was handed before the grant may not stand: hand it over again.
    if (before !== undefined && state === 'granted') {
      this.scheduled = '';
      this.queueReminders();
    }
    if (this.hintDismissed !== undefined && this.hintDismissed !== state) {
      this.hintDismissed = undefined;
      this.storeDevice().catch(() => undefined);
    }
    this.showHint();
    return state;
  };

  private showHint(): void {
    const p = this.permission.value;
    const show = this.phone && this.upcoming > 0 && (p === 'prompt' || p === 'denied') && p !== this.hintDismissed;
    this.hint.set(show ? p : null);
  }

  /**
   * A reminder was set here. On a phone whose OS hasn't asked yet, it asks
   * now, once; the reminder is kept whatever the answer.
   */
  private askOnReminder(): void {
    const p = this.permission.value;
    if (!this.phone || p === 'granted' || p === 'denied' || this.asking) return;
    this.asking = true;
    this.account.platform.notifications
      .permission()
      .then((now) => (now === 'prompt' ? this.requestNotificationPermission() : this.notePermission(now)))
      .catch((e: unknown) => this.log(`reminders: asking for the permission failed: ${logReason(e)}`))
      .finally(() => (this.asking = false));
  }

  private checkPermission(): void {
    this.notificationPermission().catch((e: unknown) => this.log(`reminders: reading the permission failed: ${logReason(e)}`));
  }

  /** A change of account key to tell the user about: unconfirmed, or the new words until `keyChangeSeen`. It survives a restart. */
  get keyChange(): Readable<KeyChange | null> {
    return this.account.keyChange;
  }

  keyChangeSeen(): Promise<void> {
    return this.account.keyChangeSeen();
  }

  /** E2EE §9.2. Every other session is signed out. The new words are in `keyChange` too. While one is unconfirmed: tries that one again. */
  async changeAccountKey(): Promise<{ accountKeyWords: string[] }> {
    return { accountKeyWords: await this.account.changeAccountKey() };
  }

  /** Rejects while a change of account key is unconfirmed. */
  showAccountKey(): Promise<string[]> {
    return this.account.showWords();
  }

  /** Closes the connection and stops every timer; the outbox stays for next time. */
  async stop(): Promise<void> {
    this.close();
    await this.sync.stop();
  }

  private close(): void {
    this.closed = true;
    clearTimeout(this.midnight);
    for (const off of this.unhook.splice(0)) off();
  }

  // --- lists -----------------------------------------------------------

  /** Every list on this device, oldest first. */
  get lists(): Readable<ListSummary[]> {
    return this.summaries;
  }

  get inbox(): ListId {
    return this.account.inbox;
  }

  async createList(name: string): Promise<ListId> {
    const id = await this.sync.createList(name);
    await this.loadStates();
    return id;
  }

  /** A list on this device; throws for one it doesn't hold. */
  list(id: ListId): ListHandle {
    const doc = this.sync.doc(id);
    const state = this.states.get(id);
    if (doc === undefined) throw new Error(`no list ${id} on this device`);
    const sync = this.sync;
    return {
      id,
      inbox: id === this.account.inbox,
      role: state !== undefined && this.isOwner(state) ? 'owner' : 'member',
      members: state?.members ?? [],
      names: memberNames(doc.people(), state),
      content: doc.readable(id),
      setName: (name) => doc.setName(name),
      addTask: (title, opts) => {
        const item = doc.addTask(title, opts);
        if (opts?.remindAt !== undefined) this.askOnReminder();
        return item;
      },
      addNote: (text, opts) => doc.addNote(text, opts),
      setTitle: (item, title) => doc.setTitle(item, title),
      setBody: (item, body) => doc.setBody(item, body),
      toggleDone: (item, done) => doc.toggleDone(item, done),
      setDue: (item, due) => doc.setDue(item, due),
      setRepeat: (item, rule) => doc.setRepeat(item, rule),
      setReminder: (item, at) => {
        const set = doc.setReminder(item, at);
        if (set && at !== null) this.askOnReminder();
        return set;
      },
      assign: (item, assignee) => doc.assign(item, assignee),
      move: (item, toIndex) => doc.move(item, toIndex),
      remove: (item) => doc.remove(item),
      moveToList(item, target, index) {
        const to = sync.doc(target);
        return to !== undefined && moveItem(doc, to, item, index);
      },
      delete: () => sync.deleteList(id),
      keep: async () => {
        const kept = await sync.keep(id);
        await this.loadStates();
        return kept;
      },
      discard: () => sync.discard(id),
      openInvites: state?.openInvites ?? [],
      addMember: (signPub) => this.changeMembers(() => addMember(this.account, id, signPub)),
      removeMember: (signPub) => this.changeMembers(() => removeMember(this.account, id, signPub)),
      createInvite: async (opts) => {
        const made = await createInvite(this.account, id, doc.snapshot(id).name, this.account.name.value, opts?.ttlMs);
        await this.loadStates();
        return made;
      },
      revokeInvite: (invitePub) => this.changeMembers(() => revokeInvite(this.account, id, invitePub)),
      leave: () => sync.leaveList(id),
    };
  }

  /** Everyone we share, or shared, a list with: "Share with…" offers these before a link. */
  knownContacts(): Promise<PublicIdentity[]> {
    return this.account.platform.vault.knownContacts(this.account.handle);
  }

  /** An identity's safety code, six groups of five digits, to compare out of band (E2EE §6.4). */
  safetyCode(id: PublicIdentity): Promise<string[]> {
    return this.account.platform.vault.safetyCode(id);
  }

  /** Others joining, being added or removed, leaving, and new epochs, in our lists ("Anna joined"); lists we lost access to. */
  get notices(): Readable<Notice[]> {
    return this.account.notices;
  }

  /** When each new device signed in to this account, until `dismissNewDevices` (E2EE §9.1). Not this device. */
  get newDevices(): Readable<Date[]> {
    return this.account.newDevices;
  }

  /** The user saw the new-device notice; it doesn't come back on this device. */
  dismissNewDevices(): Promise<void> {
    return this.account.dismissNewDevices();
  }

  private async openInvite(link: string): Promise<JoinableInvite> {
    const parsed = parseInviteLink(link);
    if (parsed === null) throw new InviteError('bad-link');
    if (parsed.server !== this.server.replace(/\/+$/, '')) throw new InviteError('other-server');
    const opened = await openInvite(this.account.platform, link);
    return {
      ...opened,
      join: async () => {
        const list = await this.sync.join(opened);
        await this.loadStates();
        return list;
      },
    };
  }

  /** A membership change, then the verified states again. */
  private async changeMembers(change: () => Promise<unknown>): Promise<void> {
    await change();
    await this.loadStates();
  }

  // --- views -----------------------------------------------------------

  /** Open tasks that are mine, due today or earlier, across every list. */
  get today(): Readable<TaskRef[]> {
    return this.todayRefs;
  }

  /**
   * Today's date on the device (`YYYY-MM-DD`), the one the views use. It
   * changes at local midnight, and on a wake or a return to the foreground
   * after a midnight the app slept through.
   */
  get date(): Readable<string> {
    return this.day;
  }

  get myTasks(): Readable<MyTasks> {
    return this.mine;
  }

  /**
   * The order the user dragged Today and My tasks into: task ids, first
   * first. Kept in the private Inbox document, so it syncs to their devices
   * and nobody else sees it. Tasks not in it follow in the usual order.
   */
  setTaskOrder(ids: readonly string[]): void {
    this.sync.doc(this.account.inbox)?.setViewOrder(TASK_ORDER, ids);
  }

  async search(query: string): Promise<SearchHit[]> {
    return searchLists(this.snapshots(), query);
  }

  // --- health ----------------------------------------------------------

  get connection(): Readable<ConnectionState> {
    return this.sync.connection;
  }

  /** Just signed in, and the account's lists aren't all here yet: an empty page may only be waiting for them. */
  get fetching(): Readable<boolean> {
    return this.sync.fetching;
  }

  get warnings(): Readable<SecurityWarning[]> {
    return this.account.warnings;
  }

  // --- internals -------------------------------------------------------

  private log(message: string): void {
    this.opts.sync?.log?.(message);
  }

  private isOwner(state: ListState): boolean {
    return toBase64url(state.owner.signPub) === this.me;
  }

  private snapshots(): ListSnapshot[] {
    return this.sync.lists().flatMap((id) => this.sync.doc(id)?.snapshot(id) ?? []);
  }

  /** The set of lists or their membership changed: re-read every verified state from the vault, once at a time. */
  private refreshStates(): void {
    if (this.statesQueued) return;
    this.statesQueued = true;
    queueMicrotask(() => {
      this.statesQueued = false;
      void this.loadStates();
    });
  }

  private async loadStates(): Promise<void> {
    const { vault } = this.account.platform;
    const ids = this.sync.lists();
    const states = await Promise.all(ids.map((id) => vault.listState(this.account.handle, id).catch(() => undefined)));
    this.states.clear();
    ids.forEach((id, i) => states[i] !== undefined && this.states.set(id, states[i]));
    this.shareName(false);
    this.recompute();
  }

  private recompute(): void {
    const lists = this.snapshots();
    const ctx = { me: this.me, today: localDateString(this.now()) };
    this.day.set(ctx.today);
    this.queueReminders();
    const order = this.sync.doc(this.account.inbox)?.viewOrder(TASK_ORDER) ?? [];
    this.todayRefs.set(inOrder(todayView(lists, ctx), order));
    const mine = myTasksView(lists, ctx);
    this.mine.set({ today: inOrder(mine.today, order), upcoming: inOrder(mine.upcoming, order), planned: inOrder(mine.planned, order) });
    this.summaries.set(
      lists
        .map((l) => ({ l, state: this.states.get(l.id) }))
        .sort((a, b) => (a.state?.created ?? Infinity) - (b.state?.created ?? Infinity) || a.l.id.localeCompare(b.l.id))
        .map(({ l, state }) => {
          const members = state?.members ?? [];
          return {
            id: l.id,
            name: l.name,
            inbox: l.id === this.account.inbox,
            openTasks: openTaskCount(l),
            doneTasks: l.items.filter((i) => i.type === 'task' && i.done).length,
            role: state !== undefined && this.isOwner(state) ? 'owner' : 'member',
            members,
            shared: members.length > 1,
            lost: l.lost === true,
            readOnly: this.sync.doc(l.id)?.readOnly === true,
            names: memberNames(l.people, state),
          };
        }),
    );
    this.saveWidget();
  }

  /** After every recompute: hand the widget Today and tomorrow, when that changed. */
  private saveWidget(): void {
    const { widget } = this.account.platform;
    if (widget === undefined || this.closed) return;
    const tomorrow = addDays(this.day.value, 1);
    const titles = this.prefs.value.widgetTitles;
    const inbox = this.opts.reminderText?.inbox ?? '';
    const tasks = [...this.todayRefs.value, ...this.mine.value.upcoming.filter((t) => t.item.due === tomorrow)].map((t) =>
      titles
        ? {
            due: t.item.due!,
            title: t.item.title,
            ...(t.item.remindAt !== undefined ? { at: t.item.remindAt } : {}),
            list: t.listId === this.account.inbox ? inbox : t.listName,
          }
        : { due: t.item.due! },
    );
    const { clock } = this.prefs.value;
    const snapshot: WidgetSnapshot = { tasks, ...(titles && clock !== undefined ? { clock } : {}), ...(this.widgetTheme !== undefined ? { theme: this.widgetTheme } : {}) };
    const key = JSON.stringify(snapshot);
    if (key === this.widgetKey) return;
    this.widgetKey = key;
    this.widgeting = widget.save(snapshot).catch((e: unknown) => {
      this.widgetKey = '';
      this.log(`widget: not saved: ${logReason(e)}`);
    });
  }

  /**
   * After every change, local or synced: hand the OS the reminders this
   * device should have, once per tick and only when
   * they differ from what it already has.
   */
  private queueReminders(): void {
    if (this.remindersQueued || this.closed) return;
    this.remindersQueued = true;
    queueMicrotask(() => {
      this.remindersQueued = false;
      if (this.closed) return;
      const { notifications } = this.account.platform;
      const text = this.opts.reminderText;
      const lists = this.snapshots().map((l) => (l.id === this.account.inbox && text !== undefined ? { ...l, name: text.inbox } : l));
      const reminders = planReminders({
        lists,
        me: this.me,
        now: this.now().getTime(),
        maxPending: notifications.maxPending,
        showTitle: this.prefs.value.reminderTitles,
        ...(text !== undefined ? { genericTitle: text.generic } : {}),
      });
      this.upcoming = reminders.length;
      this.showHint();
      const key = JSON.stringify(reminders);
      if (key === this.scheduled) return;
      this.scheduled = key;
      // Counts and durations only: `reminders` holds titles and list names.
      const next = reminders[0] === undefined ? '' : `, next in ${Math.round((reminders[0].at.getTime() - this.now().getTime()) / 1000)} s`;
      // On a phone the OS shows them only with the permission, so it goes along.
      const permission = this.phone ? `, permission ${this.permission.value ?? 'not read yet'}` : '';
      this.log(`reminders: ${reminders.length} upcoming${next}${permission}`);
      this.reminding = notifications.replaceAll(reminders).then(
        () => this.log('reminders: plan accepted'),
        (e: unknown) => {
          this.scheduled = '';
          this.log(`reminders: plan not accepted: ${logReason(e)}`);
        },
      );
    });
  }

  /** Background refresh: catch up, then wait until the reminders that brought are with the OS. */
  private async wake(): Promise<void> {
    this.checkDate();
    try {
      await this.sync.wake();
    } finally {
      await Promise.all([this.reminding, this.widgeting]);
      this.log('wake: reminders with the OS');
    }
  }

  /** A timer can fire late, or not at all, while the device sleeps: a date that has moved on is taken up here. */
  private checkDate(): void {
    if (this.closed || localDateString(this.now()) === this.day.value) return;
    clearTimeout(this.midnight);
    this.recompute();
    this.scheduleMidnight();
  }

  /** Today changes at local midnight even when nothing else does. */
  private scheduleMidnight(): void {
    const now = this.now();
    const [y, m, d] = addDays(localDateString(now), 1).split('-').map(Number) as [number, number, number];
    const ms = new Date(y, m - 1, d).getTime() - now.getTime();
    this.midnight = setTimeout(() => {
      this.recompute();
      this.scheduleMidnight();
    }, ms + 1000);
  }
}
