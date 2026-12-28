/**
 * The sync engine (Sync protocol): one WebSocket per
 * account, every list subscribed, catch-up from the stored `since`, the
 * outbox, snapshots, and a Yjs document per list that the UI edits through
 * `ListDoc`. Membership comes from the vault's verified logs; `group`
 * frames, reconnects and an hourly timer bring them up to date.
 *
 * Everything that changes state runs one step at a time on a single queue
 * (`run`), in frame order, so the handlers never interleave. Only saving
 * edits has a queue of its own (`save`), which never waits for the network.
 */

import * as Y from 'yjs';
import { ApiError, loginRefused, updateNeeded, type Account } from '../account/account.js';
import { ListDoc } from '../list/doc.js';
import type { Socket } from '../platform/index.js';
import { Writable, type Readable } from '../readable.js';
import { toBase64url } from '../base64url.js';
import { logReason } from '../log-reason.js';
import { joinInvite, type OpenedInvite } from '../invite/join.js';
import type { ListId, ListState, OpenedContent } from '../platform/vault.js';
import { Retries } from './retries.js';
import { splitUpdate } from './split.js';
import { announceList, catchUp, deletedByUs, deleteList, newList, refreshLists } from './logs.js';
import { leaveList, rotateIfDue, rotationDue } from './members.js';
import { ContentStore, fromWire, toWire, type OutboxItem, type WireEntry, type WireMsg } from './store.js';

/** `update-app` / `update-server`: the server can't serve this app (`updateNeeded`); sync has stopped. */
export type ConnectionState = 'offline' | 'connecting' | 'online' | 'signed-out' | 'update-app' | 'update-server';

/** What only this device has: whole lists (perhaps edits too), or just edits. */
export type Unsent = 'lists' | 'edits';

export interface SyncOptions {
  /** Sync §7: snapshot after this many updates or bytes since the last snapshot. */
  snapshotAfter?: { updates: number; bytes: number };
  /** Sync §7: the random wait before uploading a snapshot. */
  snapshotDelayMs?: () => number;
  /** Sync §2: reconnect backoff. */
  backoff?: { firstMs: number; maxMs: number; jitterMs: number };
  /** Sync §5: the waits before a list the server failed on, a log that couldn't be fetched or an edit that couldn't be saved is tried again. */
  retry?: { firstMs: number; maxMs: number };
  /** E2EE §4.4: refetch every list's head at least this often. */
  headRefreshMs?: number;
  /** How long a background wake may take to catch up (`wake`). */
  wakeMs?: number;
  /** Sync §4: the wait before a list is read from the start a second time; doubles up to 60 times this. */
  rereadMs?: number;
  /** How long `unsent` lets what is on its way go out. */
  unsentMs?: number;
  /** Where to report what the engine does. Goes to a file on the device: events, counts and `logReason`s, never content. */
  log?: (message: string) => void;
}

/** Marks Yjs transactions that came from the server or the cache, so they aren't sent back. */
const REMOTE = Symbol('remote');

/** Server → client frames (Sync §3). */
type Frame =
  | { t: 'snapshot'; list: ListId; epoch: number; covers_seq: number; msg: WireMsg }
  | { t: 'update'; list: ListId; seq: number; msg: WireMsg }
  | { t: 'synced'; list: ListId; head: number; since_sig?: string }
  | { t: 'ack'; cid: string; seq: number }
  | { t: 'error'; cid?: string; list?: ListId; code: string; detail?: string }
  | { t: 'group'; group: ListId; head_seq: number }
  | { t: 'settings'; gen: number }
  | { t: 'bye'; reason: string };

class Replica {
  readonly doc = new ListDoc();
  since = 0;
  /** `synced` arrived for it on the current connection, and it wasn't unsubscribed since (Sync §4, ordering per connection). */
  synced = false;
  /** Between `sub` and `synced`: frames wait in `held` and are opened in one batch. */
  catchingUp = false;
  held: { snapshot?: { coversSeq: number; msg: WireMsg }; updates: { seq: number; msg: WireMsg }[] } = { updates: [] };
  /** Local Yjs updates not yet sealed and stored. */
  local: Uint8Array[] = [];
  saveQueued = false;
  /**
   * Above 0: stored content may be unopened because the log is behind. It goes up with everything that arrives in that
   * state, so a log fetched before the last arrival doesn't settle it (`load`).
   */
  unopened = 0;
  /** The newest snapshot this device knows of, and what has accumulated since (Sync §7). */
  snapshotCovers = 0;
  sinceSnapshot = { updates: 0, bytes: 0 };
  snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  /** False until the stored content opened (the vault may need the log from the server first). */
  loaded = false;
  /** Our own list the server no longer has: not subscribed, nothing sent. The user is asked once `doc.lost`. */
  lost = false;
  /** Reading from the start (`startOver`): once caught up, what the server lacks goes to it. */
  rereading = false;
  /** When a server that doesn't match may be read again, and the wait before that (`rereadMs`). */
  rereadAt = 0;
  rereadWait = 0;
  rereadTimer: ReturnType<typeof setTimeout> | undefined;

  /** The writes the server couldn't store since its last trouble with this list, and whether it takes others meanwhile. */
  readonly failed = new Set<string>();
  takesOthers = false;
  /** The outbox holds a write the server refused for good. */
  refused = false;

  constructor(readonly list: ListId) {}

  stopTimers(): void {
    clearTimeout(this.snapshotTimer);
    clearTimeout(this.rereadTimer);
  }

  apply(opened: OpenedContent[]): void {
    this.doc.doc.transact(() => {
      for (const o of opened) if ('body' in o) Y.applyUpdate(this.doc.doc, o.body, REMOTE);
    }, REMOTE);
  }

  counted(updates: { msg: WireMsg }[]): void {
    this.sinceSnapshot.updates += updates.length;
    for (const u of updates) this.sinceSnapshot.bytes += u.msg.ct.length;
  }
}

const DEFAULTS = {
  snapshotAfter: { updates: 200, bytes: 1024 * 1024 },
  snapshotDelayMs: () => Math.random() * 30_000,
  backoff: { firstMs: 1000, maxMs: 30_000, jitterMs: 1000 },
  retry: { firstMs: 1000, maxMs: 5 * 60_000 },
  headRefreshMs: 60 * 60 * 1000,
  wakeMs: 20_000,
  rereadMs: 60_000,
  unsentMs: 3000,
  log: () => undefined,
} satisfies Required<SyncOptions>;

let cidCounter = 0;
const newCid = () => `${Date.now().toString(36).padStart(9, '0')}-${(cidCounter++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export class Sync {
  readonly store: ContentStore;
  private readonly opts: Required<SyncOptions>;
  private readonly replicas = new Map<ListId, Replica>();
  private readonly state = new Writable<ConnectionState>('offline');
  /** A new device that hasn't fetched the account's lists yet, so "no lists" isn't known. Set before `start`. */
  readonly fetching = new Writable(false);
  private readonly listeners = new Set<(list: ListId | null) => void>();
  private socket: Socket | null = null;
  /** Sent and not yet acknowledged, by `cid`. Snapshots carry what they cover. */
  private readonly inflight = new Map<string, OutboxItem & { coversSeq?: number }>();
  /** Writes waiting for room in flight (`MAX_INFLIGHT`), oldest first. */
  private waiting: (OutboxItem & { coversSeq?: number })[] = [];
  /** Lists made here that the server hasn't accepted yet, with their genesis. They aren't subscribed and nothing of theirs is sent until it has. */
  private readonly unannounced = new Map<ListId, WireEntry>();
  /** Lists being left on this device: our own leave makes the server drop them, which is no news to us. */
  private readonly leaving = new Set<ListId>();
  /** Lists with writes the server couldn't store, and lists whose `sub` it refused or failed on. */
  private readonly writes: Retries<Replica>;
  private readonly subs: Retries<Replica>;
  /** Lists whose log couldn't be fetched, and lists with edits that couldn't be sealed or stored. */
  private readonly logs: Retries<Replica>;
  private readonly saves: Retries<Replica>;
  /** The lists of each `sub` sent on this connection, by `cid`: refused for its rate, it is refused whole. */
  private readonly subFrames = new Map<string, ListId[]>();
  private queue: Promise<void> = Promise.resolve();
  private saving: Promise<void> = Promise.resolve();
  private reconcileQueued = false;
  /** A reconcile has brought in every list the server has for us. */
  private listsKnown = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshTimer: ReturnType<typeof setInterval> | undefined;
  private readonly unhook: (() => void)[] = [];
  private stopped = true;
  /** Mobile, in the background: the socket stays closed except during a wake. */
  private hidden = false;

  constructor(
    readonly account: Account,
    opts: SyncOptions = {},
  ) {
    this.opts = { ...DEFAULTS, ...opts };
    this.store = new ContentStore(account.platform.storage, account.handle);
    this.writes = new Retries(this.opts.retry, (lists) => void this.run(() => this.probe(lists)));
    this.subs = new Retries(this.opts.retry, (lists) => this.subscribe(lists));
    this.logs = new Retries(this.opts.retry, (lists) => lists.forEach((r) => void this.refetchLog(r)));
    this.saves = new Retries(this.opts.retry, (lists) => lists.forEach((r) => void this.save(r)));
  }

  get connection(): Readable<ConnectionState> {
    return this.state;
  }

  /** Lists on this device, in no particular order. */
  lists(): ListId[] {
    return [...this.replicas.keys()];
  }

  /** The list's document; edits made through it are sealed and sent. */
  doc(list: ListId): ListDoc | undefined {
    return this.replicas.get(list)?.doc;
  }

  /** The list's content as the server has it reached this device, on this connection or an earlier one (then it is in the cache). */
  hasContent(list: ListId): boolean {
    const r = this.replicas.get(list);
    return r !== undefined && (r.synced || r.since > 0);
  }

  /** Calls `cb` when a list's content changes (with its id) or the set of lists changes (`null`). */
  onChange(cb: (list: ListId | null) => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  /**
   * Startup (Sync §8): renders every stored list from the cache straight
   * away, then connects. Works offline; edits queue in the outbox.
   */
  async start(): Promise<void> {
    this.stopped = false;
    await this.run(async () => {
      for (const [list, genesis] of await this.store.created()) this.unannounced.set(list, genesis);
      for (const list of await this.store.lists()) await this.addReplica(list);
    });
    this.resume();
  }

  /** Hooks up the triggers and timers and connects; the replicas are loaded. */
  private resume(): void {
    this.stopped = false;
    const { lifecycle, info } = this.account.platform;
    const mobile = info.kind === 'ios' || info.kind === 'android';
    this.unhook.push(
      this.state.subscribe((s) => this.retryLog(`sync: ${s}`)),
      // Nothing else is tried: every request would be refused the same way.
      this.account.update.subscribe((u) => {
        if (u === null) return;
        void this.stop().then(() => u === 'server' && this.watchServerUpdate());
        this.state.set(`update-${u}`);
      }),
      this.account.newerLogs.subscribe((lists) => {
        for (const list of lists) this.replicas.get(list)?.doc.setNewerLog();
      }),
      lifecycle.onOnline(() => this.reconnectNow()),
      lifecycle.onOffline(() => {
        const socket = this.socket;
        if (socket === null) return;
        this.opts.log('sync: network gone');
        socket.close();
        // With no network the close may never be reported; retrying is harmless if the event was wrong.
        this.socketGone();
      }),
      lifecycle.onForeground(() => {
        this.opts.log('sync: foreground');
        this.hidden = false;
        this.reconnectNow();
        this.reconcileSoon();
        void this.account.syncSettings().catch(() => undefined);
      }),
    );
    // Mobile: close the socket in the background and keep it closed until the foreground or a wake.
    this.unhook.push(
      lifecycle.onBackground(() => {
        this.opts.log(mobile ? 'sync: background, closing the socket' : 'sync: background');
        if (!mobile) return;
        this.hidden = true;
        this.socket?.close();
      }),
    );
    this.refreshTimer = setInterval(() => this.reconcileSoon(), this.opts.headRefreshMs);
    this.logs.now(); // `stop` ended the waits
    void this.connect();
  }

  /** Closes the socket and stops every timer. The outbox stays for next time. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.refreshTimer);
    for (const off of this.unhook.splice(0)) off();
    for (const r of this.replicas.values()) r.stopTimers();
    clearTimeout(this.rereadBatch);
    this.writes.stop();
    this.subs.stop();
    this.logs.stop();
    this.saves.stop();
    this.socket?.close();
    this.socket = null;
    this.saveLeft();
    await this.saving;
    await this.queue;
  }

  /**
   * What a sign-out would lose for good, or `null`. While connected, what can still go out gets `unsentMs` to do so
   * first; `sending` is called if that takes a wait. Never waits for the queue, which may be waiting for the network.
   */
  async unsent(sending?: () => void): Promise<Unsent | null> {
    const end = Date.now() + this.opts.unsentMs;
    for (let first = true; ; first = false) {
      const { left, coming } = await this.onlyHere();
      const connected = this.state.value === 'online' || this.state.value === 'connecting';
      if (!coming || !connected || Date.now() >= end) return left;
      if (first) sending?.();
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** What the server doesn't have, and whether some of it can still go out by itself. */
  private async onlyHere(): Promise<{ left: Unsent | null; coming: boolean }> {
    const stuck = (r: Replica | undefined) => r !== undefined && (r.lost || r.doc.noRoom);
    const replicas = [...this.replicas.values()];
    // Memory before the outbox: an edit moves from the one to the other, and must be seen in one of them.
    const lists = replicas.filter((r) => r.lost || this.unannounced.has(r.list));
    // While rereading, what the server lacks isn't known yet.
    const edited = replicas.filter((r) => r.local.length > 0 || r.rereading);
    const outbox = await this.store.outbox();
    return {
      left: lists.length > 0 ? 'lists' : edited.length > 0 || outbox.length > 0 ? 'edits' : null,
      coming: [...lists, ...edited].some((r) => !stuck(r)) || outbox.some((i) => i.refused === undefined && !stuck(this.replicas.get(i.list))),
    };
  }

  /** Sign-out: stops, deletes this account's content here, then signs out of the account. */
  async signOut(): Promise<void> {
    await this.stop();
    await this.store.clear();
    await this.account.signOut();
    this.state.set('signed-out');
  }

  /**
   * Creates a list with this name; it is usable at once, also offline, and syncs like any other once the server has it.
   * Rejects with the `ApiError` when the server refuses it for the account's list limit (`list_limit`); the list is
   * gone then. One made offline that meets the limit later stays on this device until there is room.
   * Also rejects, and leaves nothing behind, when this device can't store it. With `content` it is a copy, which has its
   * name in there, and is saved before the server hears of it.
   */
  async createList(name: string, content?: Uint8Array): Promise<ListId> {
    const { state, genesis } = await newList(this.account);
    const { id } = state;
    let failed: unknown;
    await this.run(async () => {
      try {
        await this.store.create(id, genesis);
        this.unannounced.set(id, genesis);
        const r = await this.addReplica(id);
        if (content === undefined) r.doc.setName(name);
        else {
          Y.applyUpdate(r.doc.doc, content);
          await this.save(r);
          if (r.local.length > 0) throw new Error('the copy could not be saved');
        }
      } catch (e) {
        failed = e;
        return this.forget(id);
      }
      // Known to be offline: don't wait on a request that can't get through; the next connect announces it.
      if (this.state.value === 'offline') return;
      const e = (await this.announce()).get(id);
      if (e instanceof ApiError && e.code === 'list_limit') {
        failed = e;
        await this.forget(id);
      }
    });
    if (failed !== undefined) throw failed;
    return id;
  }

  /**
   * Starts syncing a list whose log the vault has verified but this device
   * doesn't hold yet, without waiting for the server's `group` frame: the
   * Inbox right after sign-up or sign-in.
   */
  async track(list: ListId): Promise<void> {
    await this.run(async () => {
      if (this.replicas.has(list)) return;
      await this.store.track(list);
      this.subscribe([await this.addReplica(list)]);
    });
  }

  /** Owner only: deletes the list for everyone. */
  async deleteList(list: ListId): Promise<void> {
    await deleteList(this.account, list);
    await this.run(async () => {
      await this.forget(list);
      // Room for a list made here that the server refused for the limit.
      if (this.unannounced.size > 0 && this.state.value !== 'offline') await this.announce();
    });
  }

  /** Any member but the owner: leaves the list and forgets it here. */
  async leaveList(list: ListId): Promise<void> {
    this.leaving.add(list);
    try {
      await leaveList(this.account, list);
      await this.run(() => this.forget(list));
    } finally {
      this.leaving.delete(list);
    }
  }

  /** Joins from an opened link invite and starts syncing the list. */
  async join(opened: OpenedInvite): Promise<ListId> {
    const list = await joinInvite(this.account, opened);
    await this.track(list);
    return list;
  }

  /**
   * Resolves once nothing is in flight: connected, every list caught up, the
   * outbox empty and no list refresh waiting. Writes the server refused for good, and lists it failed on
   * `GIVE_UP_AFTER` times in a row, aren't waited for. For tests and "all saved" indicators.
   */
  async settled(timeoutMs = 10_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const queue = this.queue;
      await queue;
      const busy =
        this.state.value !== 'online' ||
        this.reconcileQueued ||
        this.unannounced.size > 0 ||
        this.inflight.size > 0 ||
        this.waiting.length > 0 ||
        [...this.replicas.values()].some((r) => this.busy(r)) ||
        (await this.store.outbox()).some((i) => {
          const r = this.replicas.get(i.list);
          return i.refused === undefined && r?.lost !== true && (r === undefined || this.writes.tries(r) < GIVE_UP_AFTER);
        });
      // Something queued meanwhile (a connect that just came up subscribes on the queue): look again.
      if (!busy && queue === this.queue) return;
      if (Date.now() > end) {
        const r = [...this.replicas.values()];
        this.opts.log(
          `sync: not settled: state ${this.state.value}, reconcile ${this.reconcileQueued}, unannounced ${this.unannounced.size}, ` +
            `inflight ${this.inflight.size}, catching up ${r.filter((x) => x.catchingUp).length}/${r.length}, ` +
            `local edits ${r.filter((x) => x.local.length > 0).length}, outbox ${(await this.store.outbox()).length}`,
        );
        throw new Error('sync did not settle');
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** The list is still catching up, opening or saving, and hasn't failed at it too often. */
  private busy(r: Replica): boolean {
    return (
      (r.catchingUp && this.subs.tries(r) < GIVE_UP_AFTER) ||
      (r.unopened > 0 && !r.lost && !this.account.newerLogs.value.has(r.list) && this.logs.tries(r) < GIVE_UP_AFTER) ||
      (r.local.length > 0 && this.saves.tries(r) < GIVE_UP_AFTER)
    );
  }

  /**
   * A background wake (iOS): connect, catch up and reconcile as on coming
   * to the foreground, wait until settled, then close again if still in the
   * background. Rejects if it doesn't settle within `wakeMs`.
   */
  async wake(): Promise<void> {
    const started = Date.now();
    const took = () => `${((Date.now() - started) / 1000).toFixed(1)} s`;
    this.opts.log('wake: start');
    this.reconnectNow();
    this.reconcileSoon();
    try {
      await this.settled(this.opts.wakeMs);
      this.opts.log(`wake: done in ${took()}`);
    } catch (e) {
      this.opts.log(`wake: failed after ${took()}: ${logReason(e)}`);
      throw e;
    } finally {
      if (this.hidden) {
        this.opts.log('wake: still in the background, closing the socket');
        this.socket?.close();
      }
    }
  }

  // --- the queue -------------------------------------------------------

  /** Runs `fn` after everything queued before it. A failure is logged and doesn't stop the queue. */
  private run(fn: () => Promise<void>): Promise<void> {
    const next = this.queue.then(fn).catch((e: unknown) => this.opts.log(`sync: ${logReason(e)}`));
    this.queue = next;
    return next;
  }

  /**
   * Seals and stores the list's local edits, after the saves before it. Never waits for `run`, which may be waiting for
   * the network. A failure is logged and doesn't stop the saves after it.
   */
  private save(r: Replica): Promise<void> {
    const next = this.saving.then(() => this.seal(r)).catch((e: unknown) => this.opts.log(`sync: ${logReason(e)}`));
    this.saving = next;
    return next;
  }

  /** Edits that couldn't be saved get another try, e.g. now that a key may have arrived. */
  private saveLeft(): void {
    for (const r of this.replicas.values()) if (r.local.length > 0) void this.save(r);
  }

  private changed(list: ListId | null): void {
    for (const cb of [...this.listeners]) cb(list);
  }

  // --- lists -----------------------------------------------------------

  private async addReplica(list: ListId): Promise<Replica> {
    const r = new Replica(list);
    this.replicas.set(list, r);
    r.doc.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE) return;
      r.local.push(update);
      if (r.saveQueued) return;
      r.saveQueued = true;
      queueMicrotask(() => void this.save(r));
    });
    r.doc.subscribe(() => this.changed(list));
    if (this.account.newerLogs.value.has(list)) r.doc.setNewerLog();
    await this.load(r);
    this.changed(null);
    return r;
  }

  /**
   * Opens the stored content and the outbox into the document. What needs a newer log waits for it (`waitForLog`);
   * `fetched` is `r.unopened` from before the log was brought up to date: if nothing came since, what is still
   * rejected is rejected for good.
   */
  private async load(r: Replica, fetched?: number): Promise<void> {
    const c = await this.store.load(r.list);
    const outbox = await this.store.outbox(r.list);
    r.refused = outbox.some((i) => i.refused !== undefined);
    this.showUnsynced(r);
    const msgs = [...c.snapshots.map((s) => s.msg), ...c.updates.map((u) => u.msg), ...outbox.map((o) => o.msg)];
    let opened: OpenedContent[];
    try {
      opened = await this.account.platform.vault.openContents(this.account.handle, r.list, msgs.map(fromWire));
    } catch {
      return this.waitForLog(r); // the vault has no verified log for it yet
    }
    const waits = fetched === undefined ? opened.some(needsLog) : fetched !== r.unopened;
    // The first load shows the cache as it is: a head the server never showed us was warned of when it arrived.
    r.apply(waits && r.loaded ? opened.filter((o) => !needsLog(o)) : opened);
    r.since = c.since;
    r.snapshotCovers = Math.max(0, ...c.snapshots.map((s) => s.coversSeq));
    r.sinceSnapshot = { updates: 0, bytes: 0 };
    r.counted(c.updates.filter((u) => u.seq > r.snapshotCovers));
    r.rereading = c.since === 0 && c.snapshots.some((s) => s.coversSeq === 0);
    r.loaded = true;
    if (waits) return this.waitForLog(r);
    r.unopened = 0;
    this.logs.done(r);
    if (fetched !== undefined) this.report(r.list, opened);
  }

  /** Stored content can't be opened, or not judged, until the log is there: `refetchLog` tries, ever less often. */
  private waitForLog(r: Replica): void {
    // The first starts the tries; from then on one is always waiting or under way.
    if (r.unopened++ === 0) this.logs.failed(r);
  }

  /** Loads the list again now that its log may be newer. Returns whether it has to be subscribed. */
  private async reopen(r: Replica, fetched?: number): Promise<boolean> {
    const { loaded } = r;
    await this.load(r, fetched);
    if (r.unopened > 0) return false;
    await this.requeueStale(r.list);
    this.maybeSnapshot(r);
    // Read from the start, but what the server lacks couldn't be told without opening everything: once more.
    return !loaded || (r.rereading && r.synced);
  }

  private async forget(list: ListId): Promise<void> {
    const r = this.replicas.get(list);
    r?.stopTimers();
    if (r !== undefined) for (const retries of [this.writes, this.subs, this.logs, this.saves]) retries.done(r);
    this.replicas.delete(list);
    await this.saving; // one under way would put its edit back into the outbox
    this.unannounced.delete(list);
    this.dropSent(list);
    this.socket?.send({ t: 'unsub', lists: [{ list }] });
    await this.store.forget(list);
    await this.account.platform.vault.forgetList(this.account.handle, list).catch(() => undefined);
    this.changed(null);
  }

  /** Nothing sent for the list counts as on its way any more. What is in the outbox stays there. */
  private dropSent(list: ListId): void {
    for (const [cid, item] of this.inflight) if (item.list === list) this.inflight.delete(cid);
    this.waiting = this.waiting.filter((i) => i.list !== list);
    this.next();
  }

  /**
   * Tells the server about the lists made here that it doesn't have yet,
   * then subscribes them and sends what was written in them meanwhile. One
   * that fails stays for the next connect or reconcile.
   */
  private async announce(): Promise<Map<ListId, unknown>> {
    const failed = new Map<ListId, unknown>();
    for (const [list, genesis] of [...this.unannounced]) {
      try {
        await announceList(this.account, genesis);
      } catch (e) {
        this.opts.log(`sync: creating ${list} on the server failed: ${logReason(e)}`);
        failed.set(list, e);
        const r = this.replicas.get(list);
        if (e instanceof ApiError && e.code === 'list_limit' && r !== undefined && !r.doc.noRoom) {
          // Kept here read-only until there is room; then the next announce takes it and unlocks it.
          r.doc.setNoRoom(true);
          this.account.noRoom(list, r.doc.name, e.limit ?? 0);
        }
        continue;
      }
      await this.store.announced(list);
      this.unannounced.delete(list);
      const r = this.replicas.get(list);
      if (r === undefined) continue;
      r.doc.setNoRoom(false);
      this.subscribe([r]);
      for (const item of await this.store.outbox(list)) this.send(item);
    }
    return failed;
  }

  /** A `group` frame, a reconnect or the hourly timer: verify every log against the server (E2EE §4.4). */
  private reconcileSoon(): void {
    if (this.reconcileQueued) return;
    this.reconcileQueued = true;
    void this.run(async () => {
      this.reconcileQueued = false;
      await this.reconcile();
    });
  }

  /**
   * Brings every log up to date, drops lists the server no longer lists for
   * us (removed, left, deleted), and adds and subscribes new ones. A list
   * whose log can't be fetched or verified keeps its last verified state and
   * is tried again next time; it doesn't hold up the others.
   */
  private async reconcile(): Promise<void> {
    await this.announce();
    const { listed, states } = await refreshLists(this.account, (list, e) =>
      this.opts.log(`sync: refreshing ${list} failed: ${logReason(e)}`),
    );
    const back: Replica[] = [];
    for (const list of [...this.replicas.keys()]) {
      const r = this.replicas.get(list)!;
      if (listed.has(list) && r.lost) {
        r.lost = false;
        r.doc.setLost(false);
        back.push(r);
      }
      if (listed.has(list) || this.unannounced.has(list)) continue;
      const left = this.leaving.has(list);
      const name = this.replicas.get(list)?.doc.name ?? '';
      const owner = await this.account.platform.vault.listState(this.account.handle, list).then(
        (s) => toBase64url(s.owner.signPub),
        () => null,
      );
      const inbox = list === this.account.inbox;
      const ours = inbox || owner === toBase64url(this.account.identity.signPub);
      // Ours only goes when we deleted it: the server may have lost it, or say so (E2EE §8.5).
      if (!left && ours && !(await this.weDeleted(r, inbox))) continue;
      await this.forget(list);
      // Someone else's list: deleted, or we were removed; which is not for us to know. Our own just goes.
      if (!left && owner !== null && !ours) this.account.lostAccess(list, name);
    }
    const fresh: Replica[] = [];
    for (const s of states) {
      const r = this.replicas.get(s.id);
      if (r === undefined) {
        await this.store.track(s.id);
        fresh.push(await this.addReplica(s.id));
      } else if ((!r.loaded || r.unopened > 0) && (await this.reopen(r))) fresh.push(r);
    }
    this.saveLeft();
    this.subscribe([...back, ...fresh]); // one frame: the server limits them
    for (const r of back) for (const item of await this.store.outbox(r.list)) this.send(item);
    if ([...listed].every((list) => this.replicas.has(list))) this.listsKnown = true;
    this.fetchedAll();
    await this.rotateDue(states);
    // Membership may have changed without the set of lists changing.
    this.changed(null);
  }

  /** Ends `fetching` once every list the server has for us is here, with its content. */
  private fetchedAll(): void {
    if (this.listsKnown && this.socket !== null && ![...this.replicas.values()].some((r) => r.catchingUp)) this.fetching.set(false);
  }

  /** Our list isn't on the server: whether another device of ours deleted it. If not, it is kept, and the user asked. */
  private async weDeleted(r: Replica, inbox: boolean): Promise<boolean> {
    if (inbox && !r.lost) this.account.inboxLost();
    r.lost = true;
    this.dropSent(r.list); // refused, whether the answer is here yet or not: it goes again if the list comes back
    // Its refused `sub` gets no `synced`, which `settled` would wait for.
    r.catchingUp = r.synced = false;
    if (inbox || r.doc.lost) return false; // the Inbox stays usable, its changes wait in the outbox
    try {
      if (await deletedByUs(this.account, r.list)) return true;
    } catch (e) {
      this.opts.log(`sync: asking whether ${r.list} was deleted failed: ${logReason(e)}`);
      return false; // no answer: again at the next reconcile
    }
    r.doc.setLost(true);
    return false;
  }

  /** After a leave, a revoked link or an unused one that expired, someone outside may hold the key (E2EE §6.1, §8.2). */
  private async rotateDue(states: ListState[]): Promise<void> {
    const me = toBase64url(this.account.identity.signPub);
    const now = Date.now();
    for (const s of states) {
      if (!rotationDue(s, me, now)) continue;
      await rotateIfDue(this.account, s.id, now).catch((e: unknown) =>
        this.opts.log(`sync: rotating ${s.id} failed: ${logReason(e)}`),
      );
    }
  }

  // --- connection ------------------------------------------------------

  private async connect(): Promise<void> {
    if (this.stopped || this.socket !== null || this.state.value === 'signed-out') return;
    this.state.set('connecting');
    const started = Date.now();
    let socket: Socket;
    try {
      socket = await this.account.platform.transport.openSocket('/v1/sync');
    } catch (e) {
      this.retryLog(`sync: socket failed (${logReason(e)}), signing in again`);
      // Perhaps the session expired: any request signs in again (Account.request), then retry.
      // A refused login means the key changed or the account is gone: stop until the user signs in again.
      let refused = false;
      const reauthed = await this.account.request('GET', '/v1/account').then(
        () => true,
        (e: unknown) => {
          refused = loginRefused(e);
          return false;
        },
      );
      this.retryLog(`sync: signing in again ${reauthed ? 'worked' : refused ? 'refused' : 'failed'}`);
      if (refused) return this.state.set('signed-out');
      try {
        if (!reauthed || this.stopped) throw new Error('offline');
        socket = await this.account.platform.transport.openSocket('/v1/sync');
      } catch (e) {
        this.retryLog(`sync: socket failed again: ${logReason(e)}`);
        if (this.stopped) return;
        this.state.set('offline');
        return this.reconnectLater();
      }
    }
    if (this.stopped) return socket.close();
    const opened = Date.now();
    this.opts.log(`sync: socket open in ${opened - started} ms`);
    this.attempt = 0;
    this.socket = socket;
    socket.onMessage((f) => void this.run(() => this.handle(f as Frame)));
    socket.onClose(() => {
      if (this.socket !== socket) return;
      this.opts.log(`sync: socket closed after ${Math.round((Date.now() - opened) / 1000)} s`);
      this.socketGone();
    });
    this.state.set('online');
    // A connection is when settings catch up, both ways: a `settings` frame only says so while connected, and an older server sends none.
    void this.account.syncSettings().catch(() => undefined);
    void this.account.settleKey().catch(() => undefined);
    void this.run(async () => {
      this.subscribe([...this.replicas.values()].filter((r) => r.loaded));
      this.writes.now();
      this.saveLeft();
      for (const item of await this.store.outbox()) this.send(item);
      await this.announce();
    });
  }

  private socketGone(): void {
    this.socket = null;
    this.inflight.clear();
    this.waiting = [];
    this.subFrames.clear();
    for (const r of this.replicas.values()) r.catchingUp = r.synced = false;
    if (this.state.value !== 'signed-out') {
      this.state.set('offline');
      this.reconnectLater();
    }
  }

  /** Sync §2: 1 s, 2 s, 4 s … capped at 30 s, plus up to 1 s of jitter. */
  private reconnectLater(): void {
    if (this.stopped) return;
    if (this.hidden) return this.opts.log('sync: in the background, not reconnecting');
    const delay = this.backoffDelay();
    this.retryLog(`sync: reconnecting in ${Math.round(delay)} ms`);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  private backoffDelay(): number {
    const { firstMs, maxMs, jitterMs } = this.opts.backoff;
    return Math.min(maxMs, firstMs * 2 ** this.attempt++) + Math.random() * jitterMs;
  }

  /**
   * After `update-server`, sync has stopped. The server may be updated, so it is asked again when the network comes
   * back, in the foreground and on the reconnect backoff; once it answers at our level, sync resumes. A server that
   * now refuses this app turns it into `update-app`, which only an app update fixes.
   */
  private watchServerUpdate(): void {
    const { lifecycle } = this.account.platform;
    let live = true;
    let checking = false;
    const check = async (): Promise<void> => {
      if (!live || checking) return;
      checking = true;
      clearTimeout(this.reconnectTimer);
      const e = await this.account.request('GET', '/v1/account').then(() => null, (e: unknown) => e);
      checking = false;
      if (!live) return;
      if (e === null || updateNeeded(e) === 'app') {
        for (const off of this.unhook.splice(0)) off();
        this.attempt = 0;
        if (e !== null) {
          this.account.update.set('app');
          return this.state.set('update-app');
        }
        this.opts.log('sync: the server speaks our level again');
        this.account.update.set(null);
        return this.resume();
      }
      this.retryLog(`sync: the server still can't serve this app (${logReason(e)})`);
      this.reconnectTimer = setTimeout(() => void check(), this.backoffDelay());
    };
    this.attempt = 0;
    this.unhook.push(
      () => (live = false),
      lifecycle.onOnline(() => void check()),
      lifecycle.onForeground(() => void check()),
    );
    this.reconnectTimer = setTimeout(() => void check(), this.backoffDelay());
  }

  /** For what repeats each try: a server away for a day is tried every 30 s, which would push everything else out of the log. */
  private retryLog(message: string): void {
    if (this.attempt < 2) this.opts.log(message);
  }

  private reconnectNow(): void {
    if (this.stopped || this.socket !== null) return;
    clearTimeout(this.reconnectTimer);
    this.attempt = 0;
    void this.connect();
  }

  private subscribe(all: Replica[]): void {
    const replicas = all.filter((r) => !this.unannounced.has(r.list) && !r.lost);
    if (this.socket === null || replicas.length === 0) return;
    for (const r of replicas) {
      this.subs.trying(r);
      r.catchingUp = true;
      r.synced = false;
      r.held = { updates: [] };
    }
    this.opts.log(`sync: subscribing to ${replicas.length} lists`);
    // At most 500 subscriptions per connection (Sync §6); lists are few.
    const cid = newCid();
    this.subFrames.set(cid, replicas.map((r) => r.list));
    this.socket.send({ t: 'sub', cid, lists: replicas.map((r) => ({ list: r.list, since: r.since })) });
  }

  // --- outgoing --------------------------------------------------------

  /**
   * Seals the local edits not saved yet as one update, keeps it in the outbox, and sends it. If that fails they stay
   * in `local`, in memory only: nothing is stored unsealed. Only on the `save` queue.
   */
  private async seal(r: Replica): Promise<void> {
    r.saveQueued = false;
    const gone = () => this.replicas.get(r.list) !== r;
    const n = r.local.length;
    if (n === 0 || gone()) return;
    this.saves.trying(r);
    let items: OutboxItem[];
    try {
      items = await this.queueUpdate(r, Y.mergeUpdates(r.local));
    } catch (e) {
      if (gone()) return;
      if (this.saves.tries(r) === 0) this.opts.log(`sync: saving an edit to ${r.list} failed: ${logReason(e)}`);
      if (!this.stopped) this.saves.failed(r);
      return this.showUnsynced(r);
    }
    r.local.splice(0, n);
    if (gone()) return;
    if (this.saves.tries(r) > 0) {
      this.saves.done(r);
      this.showUnsynced(r);
    }
    for (const item of items) this.send(item);
  }

  /** Seals an update and stores it in the outbox, in parts if it is large: all of them or none. The caller sends them. */
  private async queueUpdate(r: Replica, update: Uint8Array): Promise<OutboxItem[]> {
    const items: OutboxItem[] = [];
    for (const part of splitUpdate(update, MAX_UPDATE_BYTES)) {
      const sealed = await this.account.platform.vault.sealContent(this.account.handle, r.list, 'update', part);
      items.push({ cid: newCid(), list: r.list, msg: toWire(sealed) });
    }
    await this.store.requeue([], items);
    return items;
  }

  // --- the server lost something ----------------------------------------

  /**
   * "Keep", for a list that is `ListDoc.lost`. One that was never shared
   * goes back to the server as it is, under its own id, so two devices
   * can't make two of it; the server wouldn't take a longer log again, so
   * any other becomes a new private list. Returns the id it has now. Rejects when that can't be saved here: the list
   * then still waits for an answer.
   */
  async keep(list: ListId): Promise<ListId> {
    const old = this.replicas.get(list);
    if (old === undefined || !old.lost) return list;
    const genesis = await this.account.platform.vault.loneGenesis(this.account.handle, list);
    if (genesis === null) {
      const id = await this.createList('', Y.encodeStateAsUpdate(old.doc.doc));
      await this.run(() => this.forget(list));
      return id;
    }
    let failed: unknown;
    await this.run(async () => {
      if (!old.lost) return; // another device was first
      const wire = { entry: toBase64url(genesis.raw), sig: toBase64url(genesis.sig) };
      try {
        await this.startOver(old, wire);
      } catch (e) {
        failed = e;
        return;
      }
      this.unannounced.set(list, wire);
      old.lost = false;
      old.doc.setLost(false);
      await this.announce();
    });
    if (failed !== undefined) throw failed;
    return list;
  }

  /** "Delete": from this device only. */
  async discard(list: ListId): Promise<void> {
    await this.run(() => this.forget(list));
  }

  /** Keeps our whole state under number 0 and moves the cursor to the start. */
  private async startOver(r: Replica, genesis?: WireEntry): Promise<void> {
    await this.save(r);
    const sealed = await this.account.platform.vault.sealContent(this.account.handle, r.list, { snapshot: { coversSeq: 0 } }, Y.encodeStateAsUpdate(r.doc.doc));
    await this.store.startOver(r.list, toWire(sealed), genesis);
    r.since = r.snapshotCovers = 0;
    r.sinceSnapshot = { updates: 0, bytes: 0 };
    r.rereading = true;
  }

  /** Lists to subscribe again from the start. */
  private readonly rereads = new Set<Replica>();
  private rereadBatch: ReturnType<typeof setTimeout> | undefined;

  /** The server isn't where we left it: read it again, now or, if that was tried lately, later. */
  private async wentBack(r: Replica): Promise<void> {
    const now = Date.now();
    clearTimeout(r.rereadTimer);
    if (now < r.rereadAt) {
      r.rereadTimer = setTimeout(() => this.subscribe([r]), r.rereadAt - now);
      return;
    }
    r.rereadWait = Math.min(r.rereadWait === 0 ? this.opts.rereadMs : r.rereadWait * 2, this.opts.rereadMs * 60);
    r.rereadAt = now + r.rereadWait;
    this.opts.log(`sync: the server went back in ${r.list}, reading it again`);
    await this.startOver(r);
    // Frames until the new catch-up are held and dropped. One `sub` for all lists: the server limits those frames.
    r.catchingUp = true;
    r.synced = false;
    r.held = { updates: [] };
    this.rereads.add(r);
    clearTimeout(this.rereadBatch);
    this.rereadBatch = setTimeout(() => {
      const all = [...this.rereads];
      this.rereads.clear();
      this.subscribe(all);
    }, 100);
  }

  /** After reading everything again: what we have and the server lacks, and only that. */
  private async sendMissing(r: Replica, served: OpenedContent[]): Promise<void> {
    if (r.doc.updateNeeded) return;
    const theirs = new Y.Doc();
    const waiting = await this.store.outbox(r.list);
    const mine = await this.account.platform.vault.openContents(this.account.handle, r.list, waiting.map((i) => fromWire(i.msg)));
    for (const o of [...served, ...mine]) if ('body' in o) Y.applyUpdate(theirs, o.body);
    const missing: Uint8Array[] = [];
    theirs.on('update', (u: Uint8Array) => missing.push(u));
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(r.doc.doc));
    theirs.destroy();
    if (missing.length === 0) return;
    for (const item of await this.queueUpdate(r, Y.mergeUpdates(missing))) this.send(item);
  }

  /**
   * Sends a write, or queues it while `MAX_INFLIGHT` are in flight: a whole outbox sent at once would be refused by
   * the server's rate limits (Sync §6), and in a burst by its flood guard, whose refusal names no write to retry.
   * While the server can't store a list's writes they stay in the outbox, except for a `probe`.
   */
  private send(item: OutboxItem & { coversSeq?: number }, probe = false): void {
    if (item.refused !== undefined) return;
    if (this.socket === null || this.unannounced.has(item.list) || this.replicas.get(item.list)?.lost) return;
    // Just saved and sent, and also found in the outbox by whoever sends all of it.
    if (this.inflight.has(item.cid) || this.waiting.some((i) => i.cid === item.cid)) return;
    const r = this.replicas.get(item.list);
    if (!probe && r !== undefined && this.writes.waiting(r) && (!r.takesOthers || r.failed.has(item.cid))) return;
    if (!probe && this.inflight.size >= MAX_INFLIGHT) return void this.waiting.push(item);
    this.inflight.set(item.cid, item);
    this.socket.send(writeFrame(item));
  }

  /** The server couldn't store a write (Sync §5): it stays in the outbox, and its list waits without a place in flight. */
  private storeFailed(item: OutboxItem): void {
    const r = this.replicas.get(item.list);
    if (r === undefined) return;
    if (!r.failed.has(item.cid)) r.takesOthers = false;
    r.failed.add(item.cid);
    this.writes.failed(r);
    if (!r.takesOthers) this.waiting = this.waiting.filter((i) => i.list !== item.list);
    this.showUnsynced(r);
  }

  /** Tries a list again: one write that failed, a different one each time, and one that hasn't, so one that always fails holds back no other. */
  private async probe(lists: Replica[]): Promise<void> {
    if (this.socket === null) return; // the next connection tries
    for (const r of lists) {
      const items = (await this.store.outbox(r.list)).filter((i) => i.refused === undefined);
      if (items.length === 0) this.recovered(r);
      const failed = items.filter((i) => r.failed.has(i.cid));
      const again = failed[(this.writes.tries(r) - 1) % failed.length];
      const other = items.find((i) => !r.failed.has(i.cid));
      for (const i of [again, other]) if (i !== undefined && !this.inflight.has(i.cid)) this.send(i, true);
    }
  }

  /** The server took a write of a list it had failed on, or refused one for good: the rest of the outbox goes too. */
  private async settledOne(r: Replica, cid: string): Promise<void> {
    if (this.writes.tries(r) === 0) return;
    const over = r.failed.delete(cid); // one that failed went through: the trouble is over for all
    if (over) r.failed.clear();
    const news = over || !r.takesOthers;
    r.takesOthers = true;
    // The rest is on its way already; the last one to land looks again.
    if (!news && [...this.inflight.values(), ...this.waiting].some((i) => i.list === r.list)) return;
    const left = (await this.store.outbox(r.list)).filter((i) => i.refused === undefined);
    if (left.length === 0) return this.recovered(r);
    const onTheWay = new Set([...this.inflight.keys(), ...this.waiting.map((i) => i.cid)]);
    for (const i of left) if (!r.failed.has(i.cid) && !onTheWay.has(i.cid)) this.send(i);
  }

  private recovered(r: Replica): void {
    this.writes.done(r);
    r.failed.clear();
    r.takesOthers = false;
    this.showUnsynced(r);
  }

  private showUnsynced(r: Replica): void {
    r.doc.setUnsynced(r.refused || Math.max(this.writes.tries(r), this.saves.tries(r)) >= UNSYNCED_AFTER);
  }

  /** Room in flight: the next waiting writes go. */
  private next(): void {
    while (this.inflight.size < MAX_INFLIGHT && this.waiting.length > 0) this.send(this.waiting.shift()!);
  }

  /** Sync §7: after enough has accumulated, and after a random wait, upload the full state. */
  private maybeSnapshot(r: Replica): void {
    const { updates, bytes } = this.opts.snapshotAfter;
    // It would claim to cover stored content that it lacks.
    const incomplete = () => r.unopened > 0 || r.rereading;
    if (incomplete()) return;
    // A list this app is too old for gets nothing from it, snapshots included.
    if (r.catchingUp || r.snapshotTimer !== undefined || r.since <= r.snapshotCovers || r.doc.updateNeeded) return;
    if (r.sinceSnapshot.updates < updates && r.sinceSnapshot.bytes < bytes) return;
    r.snapshotTimer = setTimeout(
      () =>
        void this.run(async () => {
          r.snapshotTimer = undefined;
          if (this.socket === null || !this.replicas.has(r.list) || incomplete()) return;
          // Covers what was delivered in order; the state may hold more (our own edits), which merging tolerates.
          const coversSeq = r.since;
          const body = Y.encodeStateAsUpdate(r.doc.doc);
          const sealed = await this.account.platform.vault.sealContent(this.account.handle, r.list, { snapshot: { coversSeq } }, body);
          this.send({ cid: newCid(), list: r.list, msg: toWire(sealed), coversSeq });
        }),
      this.opts.snapshotDelayMs(),
    );
  }

  // --- incoming --------------------------------------------------------

  private async handle(f: Frame): Promise<void> {
    switch (f.t) {
      case 'snapshot': {
        const r = this.replicas.get(f.list);
        if (r?.catchingUp) r.held.snapshot = { coversSeq: f.covers_seq, msg: f.msg };
        return;
      }
      case 'update': {
        const r = this.replicas.get(f.list);
        if (r === undefined || (f.seq <= r.since && !r.catchingUp)) return;
        if (r.catchingUp) r.held.updates.push({ seq: f.seq, msg: f.msg });
        else await this.live(r, f.seq, f.msg);
        return;
      }
      case 'synced': {
        const r = this.replicas.get(f.list);
        if (r?.catchingUp) {
          this.opts.log(
            `sync: ${f.list} caught up to ${f.head}: ${r.held.updates.length} updates${r.held.snapshot ? ', a snapshot' : ''}`,
          );
          await this.caughtUp(r, f.head, f.since_sig);
        }
        return;
      }
      case 'ack':
        return this.acked(f.cid, f.seq);
      case 'error':
        return this.failed(f);
      case 'group':
        this.opts.log(`sync: group ${f.group} changed`);
        return this.reconcileSoon();
      case 'settings':
        // Only the bell: the settings themselves come over HTTP, sealed.
        return this.account.settingsChanged(f.gen);
      case 'bye':
        this.opts.log(`sync: bye ${f.reason}`);
        // session-revoked: the reconnect logs in again, which a key change refuses. remove / leave: it refetches the lists.
        return;
    }
  }

  /** Catch-up is complete: store everything it brought, then open it in one batch (Sync §4). */
  private async caughtUp(r: Replica, head: number, sinceSig?: string): Promise<void> {
    if (this.rereads.has(r)) return;
    if (sinceSig !== undefined && r.since > 0) {
      const ours = await this.store.cursorSig(r.list);
      // Without a stored sig (an older app or server moved the cursor) only an empty answer tells.
      if (sinceSig === '' || (ours !== undefined && ours !== sinceSig)) {
        const later = Date.now() < r.rereadAt;
        await this.wentBack(r);
        if (!later) return;
      } else {
        if (ours === undefined) await this.store.setCursorSig(r.list, sinceSig);
        r.rereadWait = r.rereadAt = 0;
      }
    }
    this.subs.done(r);
    const { snapshot, updates } = r.held;
    r.held = { updates: [] };
    r.catchingUp = false;
    r.synced = true;
    const fresh = updates.filter((u) => u.seq > r.since);
    const msgs = [...(snapshot === undefined ? [] : [snapshot.msg]), ...fresh.map((u) => u.msg)];
    const since = Math.max(r.since, head);
    const sig = updates.find((u) => u.seq === since)?.msg.sig;
    // Read from the start, the cursor moves last: cut off before what the server lacks is queued, it is read again.
    await this.store.delivered(r.list, r.rereading ? 0 : since, sig, fresh, snapshot);
    if (!r.rereading) r.since = since;
    const opened = msgs.length > 0 ? await this.open(r, msgs) : [];
    r.apply(opened);
    if (r.rereading && r.unopened === 0) {
      await this.sendMissing(r, opened);
      await this.store.delivered(r.list, since, sig, []);
      r.since = since;
      r.rereading = false;
    }
    if (snapshot !== undefined && snapshot.coversSeq > r.snapshotCovers) {
      r.snapshotCovers = snapshot.coversSeq;
      r.sinceSnapshot = { updates: 0, bytes: 0 };
    }
    r.counted(fresh.filter((u) => u.seq > r.snapshotCovers));
    this.maybeSnapshot(r);
    // Also when it brought nothing: the list is known to be up to date from here (`hasContent`).
    this.changed(r.list);
    this.fetchedAll();
  }

  /** A live update. One with an older epoch than ours is applied, with a warning (E2EE §4.4, §7). */
  private async live(r: Replica, seq: number, msg: WireMsg): Promise<void> {
    // While rereading the cursor stays at the start, see `caughtUp`.
    await this.store.delivered(r.list, r.rereading ? 0 : seq, msg.sig, [{ seq, msg }]);
    if (!r.rereading) r.since = seq;
    const [opened] = await this.open(r, [msg]);
    if (opened !== undefined && 'body' in opened) {
      r.apply([opened]);
      const { epoch } = await this.account.platform.vault.listState(this.account.handle, r.list);
      if (opened.epoch < epoch) {
        this.account.warn([{ kind: 'withheld-removal', list: r.list }]);
        this.reconcileSoon();
      }
    }
    r.counted([{ msg }]);
    this.maybeSnapshot(r);
  }

  /**
   * Opens stored content in one vault call. Content under an epoch, by a
   * member, or citing a log head the verified log doesn't know yet means the
   * log is behind: catch it up and try those once more. If it can't be
   * fetched now, they wait for it (`waitForLog`). A head still unknown after
   * that is one the server doesn't show us: the content is applied, with a
   * `log-fork` warning (E2EE §4.4).
   */
  private async open(r: Replica, msgs: WireMsg[]): Promise<OpenedContent[]> {
    const vaultOpen = (m: WireMsg[]) => this.account.platform.vault.openContents(this.account.handle, r.list, m.map(fromWire));
    let opened: OpenedContent[];
    try {
      opened = await vaultOpen(msgs);
    } catch (e) {
      this.waitForLog(r);
      throw e;
    }
    const retry = opened.flatMap((o, i) => (needsLog(o) ? [i] : []));
    if (retry.length > 0) {
      // Waiting already: `refetchLog` has the next try, however much arrives meanwhile.
      if (r.unopened > 0 || !(await this.fetchLog(r))) {
        this.waitForLog(r);
        // Also what opened but cites a head we don't know: shown now, it would come without the warning it may call for.
        return opened.filter((o) => !needsLog(o));
      }
      const again = await vaultOpen(retry.map((i) => msgs[i]!));
      retry.forEach((i, j) => (opened[i] = again[j]!));
    }
    this.report(r.list, opened);
    return opened;
  }

  /** What was opened with the log up to date: logs what is rejected for good, and warns of heads the server doesn't show us. */
  private report(list: ListId, opened: OpenedContent[]): void {
    for (const o of opened) if ('rejected' in o) this.opts.log(`sync: rejected content in ${list}: ${o.rejected}`);
    if (opened.some((o) => 'body' in o && !o.headKnown)) this.account.warn([{ kind: 'log-fork', list }]);
  }

  /** Brings the list's log up to date; whether that worked. */
  private async fetchLog(r: Replica): Promise<boolean> {
    try {
      await catchUp(this.account, r.list);
    } catch (e) {
      if (this.logs.tries(r) < 2) this.opts.log(`sync: fetching the log of ${r.list} failed: ${logReason(e)}`);
      return false;
    }
    this.saveLeft(); // it may have brought the key they need
    return true;
  }

  /** The next try for a list that waits for its log. Not on the queue, so a request that hangs holds up no other list. */
  private async refetchLog(r: Replica): Promise<void> {
    // A connect refreshes every log anyway (`reconcile`), so nothing is asked before it and nothing extra at it.
    if (this.socket === null) return this.logs.failed(r);
    const { unopened } = r;
    const fetched = await this.fetchLog(r);
    await this.run(async () => {
      if (this.replicas.get(r.list) !== r) {
        // Forgotten meanwhile: the vault forgets what this brought, too.
        if (fetched && !this.replicas.has(r.list)) await this.account.platform.vault.forgetList(this.account.handle, r.list);
        return;
      }
      if (this.stopped || r.unopened === 0) return;
      if (fetched && (await this.reopen(r, unopened))) this.subscribe([r]);
      // Only an app update can read a log from a newer app.
      if (r.unopened > 0 && !this.account.newerLogs.value.has(r.list)) this.logs.failed(r);
    });
  }

  private async acked(cid: string, seq: number): Promise<void> {
    const item = this.inflight.get(cid);
    if (item === undefined) return;
    this.inflight.delete(cid);
    this.next();
    const r = this.replicas.get(item.list);
    if (item.coversSeq !== undefined) {
      await this.store.compact(item.list, item.coversSeq, item.msg);
      if (r !== undefined && item.coversSeq > r.snapshotCovers) {
        r.snapshotCovers = item.coversSeq;
        r.sinceSnapshot = { updates: 0, bytes: 0 };
      }
      return;
    }
    // Sync §4, ordering per connection: once `synced` for the list has
    // arrived on this connection, an ack comes after every update to the
    // list with a lower seq, so `since` may move to ours. Otherwise a device
    // that writes alone would never move it, nor ever snapshot.
    const advance = r !== undefined && r.synced && !r.rereading && seq > r.since;
    await this.store.acked(item, seq, advance ? seq : undefined);
    if (r !== undefined) {
      if (advance) r.since = seq;
      r.counted([item]);
      await this.settledOne(r, cid);
      this.maybeSnapshot(r);
    }
  }

  private async failed(f: Extract<Frame, { t: 'error' }>): Promise<void> {
    const item = f.cid === undefined ? undefined : this.inflight.get(f.cid);
    if (item === undefined) {
      // Not about one of our writes: a subscription was refused or its catch-up failed.
      this.opts.log(`sync: ${f.code}`);
      if (f.code === 'rate-limited') {
        // The server is done with these lists, so asking again can't mix two catch-ups.
        for (const list of f.list === undefined ? (this.subFrames.get(f.cid ?? '') ?? []) : [f.list]) {
          const r = this.replicas.get(list);
          if (r?.catchingUp) this.subs.failed(r);
        }
      }
      if (f.code === 'forbidden' || f.code === 'bad-request') this.reconcileSoon();
      return;
    }
    // An older server calls its own trouble `bad-request`, without a detail; real ones have one.
    const serverError = f.code === 'rate-limited' ? f.detail === 'server-error' : f.code === 'bad-request' && f.detail === undefined;
    if (f.code === 'rate-limited' && !serverError && item.coversSeq === undefined) {
      // Keeps its place in flight and goes again in a second, on this socket if it is still open; a new one resends the outbox.
      const socket = this.socket;
      setTimeout(() => {
        if (this.socket === socket && this.inflight.get(item.cid) === item) socket?.send(writeFrame(item));
      }, 1000);
      return;
    }
    this.inflight.delete(item.cid);
    if (serverError && item.coversSeq === undefined) this.storeFailed(item);
    this.next();
    if (serverError || item.coversSeq !== undefined) return; // a snapshot is only a cache; the next one will do
    switch (f.code) {
      case 'stale-epoch':
        return this.reseal(item.list);
      case 'forbidden':
        // Not a member any more, or the list is gone. The write stays in the outbox, as the server may only have lost
        // the list; it goes when the list is forgotten.
        this.reconcileSoon();
        return;
      default: {
        // too-large, bad-request: a bug or an oversized edit. It stays here and the user is told; sending it again is no use.
        this.opts.log(`sync: ${f.code} for an update to ${item.list}; kept on this device`);
        await this.store.refuse(item, f.code);
        const r = this.replicas.get(item.list);
        if (r === undefined) return;
        r.refused = true;
        this.showUnsynced(r);
        await this.settledOne(r, item.cid);
      }
    }
  }

  /** Sync §5 `stale-epoch`: fetch the log, then re-seal the list's outbox under the new epoch and resend. */
  private async reseal(list: ListId): Promise<void> {
    const r = this.replicas.get(list);
    if (r === undefined) return;
    if (r.unopened > 0 || !(await this.fetchLog(r))) return this.waitForLog(r); // `reopen` re-seals once it is there
    await this.requeueStale(list);
  }

  /** Re-seals what the outbox holds under an older epoch than the verified log's, and sends it. */
  private async requeueStale(list: ListId): Promise<void> {
    const { vault } = this.account.platform;
    const items = await this.store.outbox(list);
    if (items.length === 0) return;
    const { epoch } = await vault.listState(this.account.handle, list);
    const opened = await vault.openContents(this.account.handle, list, items.map((i) => fromWire(i.msg)));
    const old: OutboxItem[] = [];
    const fresh: OutboxItem[] = [];
    for (const [i, o] of opened.entries()) {
      if (!('body' in o) || o.epoch >= epoch || items[i]!.refused !== undefined) continue;
      old.push(items[i]!);
      fresh.push({ cid: newCid(), list, msg: toWire(await vault.sealContent(this.account.handle, list, 'update', o.body)) });
    }
    await this.store.requeue(old, fresh);
    for (const o of old) this.inflight.delete(o.cid);
    const gone = new Set(old.map((o) => o.cid));
    this.waiting = this.waiting.filter((i) => !gone.has(i.cid));
    // Items already under the current epoch were rejected by a server that is ahead of the log it serves; they go again on reconnect.
    for (const item of fresh) this.send(item);
  }
}

/** It may open, or be placed, once the log is up to date. */
const needsLog = (o: OpenedContent) => ('rejected' in o ? o.rejected === 'no-key' || o.rejected === 'not-member' : !o.headKnown);

/** Writes in flight at once on a socket, well under the server's per-socket limits (Sync §6). */
const MAX_INFLIGHT = 20;

/** Failures in a row (about 4 s) after which `settled` no longer waits for a list, so a background wake isn't held up. */
const GIVE_UP_AFTER = 3;

/** Failures in a row (about 30 s) after which a list shows that it isn't synced. */
const UNSYNCED_AFTER = 6;

/** Of plaintext: base64 and the header must fit a 512 KiB frame (Sync §6). */
const MAX_UPDATE_BYTES = 350 * 1024;

function writeFrame(item: OutboxItem & { coversSeq?: number }): Record<string, unknown> {
  return { t: item.coversSeq === undefined ? 'update' : 'snapshot', cid: item.cid, ...item.msg };
}
