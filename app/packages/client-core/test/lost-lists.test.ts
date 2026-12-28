import * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Account } from '../src/account/account.js';
import type { HttpResponse, Platform, Socket, Transport } from '../src/platform/index.js';
import { splitUpdate } from '../src/sync/split.js';
import { createInvite } from '../src/sync/members.js';
import { Sync, type SyncOptions } from '../src/sync/sync.js';
import { MemoryServer } from './platform-node/memory-server.js';
import { createMemoryPlatform } from './platform-node/memory.js';
import { NodeVault } from './platform-node/vault.js';

// A server that lost lists, says it did, or went back in time (E2EE §8.5, Sync §4). e2e/restore.test.ts does it with a
// real database backup.

const SERVER = 'https://runer.test';
const FAST: SyncOptions = { backoff: { firstMs: 5, maxMs: 20, jitterMs: 1 }, snapshotDelayMs: () => 0 };
const running: Sync[] = [];
let server: MemoryServer;

beforeEach(() => void (server = new MemoryServer()));
afterEach(async () => {
  for (const s of running.splice(0)) await s.stop();
});

type Frame = Record<string, unknown>;

/** A device's connection, which can answer falsely and counts what the device sends. */
class Wire implements Transport {
  response: ((method: string, path: string, r: HttpResponse) => HttpResponse) | undefined;
  frame: ((f: Frame) => Frame) | undefined;
  requests: string[] = [];
  /** Lists subscribed to, counted over all `sub` frames. */
  subs = 0;
  private readonly inner = server.transport();
  async request(method: string, path: string, body?: unknown) {
    this.requests.push(`${method} ${path}`);
    const r = await this.inner.request(method, path, body);
    return this.response?.(method, path, r) ?? r;
  }
  async openSocket(path: string): Promise<Socket> {
    const s = await this.inner.openSocket(path);
    return {
      send: (f) => {
        if ((f as Frame).t === 'sub') this.subs += ((f as Frame).lists as unknown[]).length;
        s.send(f);
      },
      onMessage: (cb) => s.onMessage((f) => cb(this.frame?.(f as Frame) ?? f)),
      onClose: (cb) => s.onClose(cb),
      close: () => s.close(),
    };
  }
}

type Device = { sync: Sync; wire: Wire };

async function started(platform: Platform, account: Account, opts: SyncOptions): Promise<Sync> {
  const s = new Sync(account, { ...FAST, ...opts });
  running.push(s);
  await s.start();
  return s;
}

async function signUp(opts: SyncOptions = {}): Promise<Device & { words: string }> {
  const wire = new Wire();
  const platform = createMemoryPlatform({ transport: wire });
  const { account, words } = await Account.signUp(platform, SERVER);
  return { sync: await started(platform, account, opts), wire, words: words.join(' ') };
}

async function signIn(words: string, opts: SyncOptions = {}): Promise<Device> {
  const wire = new Wire();
  const platform = createMemoryPlatform({ transport: wire });
  return { sync: await started(platform, (await Account.signIn(platform, SERVER, words))!, opts), wire };
}

/** The app started again on the same device. */
async function restarted(s: Sync, opts: SyncOptions = {}): Promise<Device> {
  await s.stop();
  const wire = new Wire();
  const p = s.account.platform;
  const platform = createMemoryPlatform({ vault: new NodeVault((p.vault as NodeVault).device), storage: p.storage, transport: wire });
  return { sync: await started(platform, (await Account.resume(platform))[0]!, opts), wire };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

const titles = (s: Sync, list: string) => s.doc(list)?.items().map((i) => i.title) ?? [];
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
/** `GET /v1/groups` without the lists `gone` picks. */
const hiding = (gone: (id: string) => boolean) => (m: string, p: string, r: HttpResponse) =>
  m === 'GET' && p === '/v1/groups' ? { ...r, body: { data: (r.body as { data: { id: string }[] }).data.filter((g) => !gone(g.id)) } } : r;

/** Two devices of one account with the list on both. */
async function pair(opts: SyncOptions = {}) {
  const a = await signUp(opts);
  const b = await signIn(a.words, opts);
  const list = await a.sync.createList('Groceries');
  a.sync.doc(list)!.addTask('milk');
  await until('the list on b', () => titles(b.sync, list).length === 1);
  await a.sync.settled();
  return { a, b, list };
}

/** The server forgets the list, as after a restore. Returns what brings it back. */
function lose(list: string): () => void {
  const g = server.groups.get(list)!;
  server.groups.delete(list);
  server.drop();
  return () => {
    server.groups.set(list, g);
    server.drop();
  };
}

describe('a list the server no longer lists', () => {
  test('an empty answer removes nothing: lists wait read-only for an answer, the Inbox stays usable', async () => {
    const { b, list } = await pair();
    const { inbox } = b.sync.account;
    b.sync.doc(list)!.addTask('unsent');
    b.wire.response = hiding(() => true);
    server.drop();
    await until('the question', () => b.sync.doc(list)?.lost === true);
    expect(titles(b.sync, list)).toEqual(['milk', 'unsent']);
    expect(b.sync.doc(list)!.addTask('no')).toBe('');
    expect(b.sync.doc(inbox)!.addTask('still works')).not.toBe('');
    expect(b.sync.account.notices.value.filter((n) => n.kind === 'inbox-lost')).toHaveLength(1);

    const after = await restarted(b.sync);
    expect(titles(after.sync, inbox)).toEqual(['still works']);
    await until('unlocked: the server lists it after all', () => after.sync.doc(list)!.lost === false);
    await after.sync.settled();
    const c = await signIn((await after.sync.account.platform.vault.showWords(after.sync.account.handle)).join(' '));
    await until('the edits on a new device', () => titles(c.sync, list).length === 2 && titles(c.sync, inbox).length === 1);
  });

  test('one our other device deleted goes without a question, also if this one was away', async () => {
    const { a, b, list } = await pair();
    await b.sync.stop();
    await a.sync.deleteList(list);
    const back = await restarted(b.sync);
    await until('gone', () => back.sync.doc(list) === undefined);
    expect(await back.sync.store.lists()).not.toContain(list);
  });

  test('a missing, forged, garbled, other list’s or other person’s deletion removes nothing', async () => {
    const { a, b, list } = await pair();
    const other = await a.sync.createList('Other');
    const x = await signUp();
    const theirs = await x.sync.createList('Theirs');
    const signed = async (s: Sync, l: string) => b64(await s.account.platform.vault.signListDeletion(s.account.handle, l));
    const false_ = [undefined, 'A'.repeat(86), '??', '', 7, await signed(a.sync, other), await signed(x.sync, theirs)];
    for (const sig of false_) {
      b.wire.response = (m, p, r) =>
        p.endsWith('/deletion') && sig !== undefined ? { ...r, status: 200, body: { data: { sig } } } : hiding((id) => id === list)(m, p, r);
      server.drop();
      await until(`the question, for ${sig}`, () => b.sync.doc(list)!.lost);
      expect(titles(b.sync, list)).toEqual(['milk']);
      b.wire.response = undefined;
      server.drop();
      await until('unlocked', () => !b.sync.doc(list)!.lost);
    }
    // The real one does.
    b.wire.response = (m, p, r) => hiding((id) => id === list)(m, p, r);
    server.deletions.set(list, { owner: b64(a.sync.account.identity.signPub), sig: await signed(a.sync, list) });
    server.drop();
    await until('gone', () => b.sync.doc(list) === undefined);
  });

  test('while the server can’t say whether it was deleted, it stays without a question', async () => {
    const { b, list } = await pair();
    b.wire.response = (m, p, r) => (p.endsWith('/deletion') ? { ...r, status: 500, body: {} } : hiding((id) => id === list)(m, p, r));
    server.drop();
    await until('it asked the server', () => b.wire.requests.some((r) => r.endsWith('/deletion')));
    await sleep(100);
    expect(b.sync.doc(list)!.lost).toBe(false);
    expect(titles(b.sync, list)).toEqual(['milk']);
    await b.sync.settled(500); // a background wake isn't held up
    const asked = b.wire.requests.length;
    await sleep(200);
    expect(b.wire.requests).toHaveLength(asked);
  });

  test('a write refused as forbidden survives a restart and is sent once the list is back', async () => {
    const { a, b, list } = await pair();
    const g = server.groups.get(list)!;
    server.groups.delete(list);
    b.sync.doc(list)!.addTask('refused');
    await until('the question', () => b.sync.doc(list)!.lost);
    server.groups.set(list, g);
    const back = await restarted(b.sync);
    expect(titles(back.sync, list)).toEqual(['milk', 'refused']);
    await until('it on a', () => titles(a.sync, list).length === 2);
  });

  test('keep: the same list goes back, once, also when two devices keep it at the same time', async () => {
    const { a, b, list } = await pair();
    lose(list);
    await until('both ask', () => a.sync.doc(list)!.lost && b.sync.doc(list)!.lost);
    expect(await Promise.all([a.sync.keep(list), b.sync.keep(list)])).toEqual([list, list]);
    await until('both have it', () => !a.sync.doc(list)!.lost && !b.sync.doc(list)!.lost);
    a.sync.doc(list)!.addTask('bread');
    await until('it syncs', () => titles(b.sync, list).length === 2);
    const c = await signIn(a.words);
    await until('it on a new device', () => titles(c.sync, list).length === 2);
    expect(c.sync.lists()).toHaveLength(2);
  });

  test('keep, before the server has answered what was sent to the lost list: it is sent again', async () => {
    const { a, b, list } = await pair();
    await a.sync.stop();
    const real = server.handle.bind(server);
    server.handle = async (s, f) => {
      if (f.t !== 'update' || server.groups.has(list)) return real(s, f);
    };
    lose(list);
    b.sync.doc(list)!.addTask('unanswered');
    await until('the question', () => b.sync.doc(list)?.lost === true);
    expect(await b.sync.store.outbox(list)).toHaveLength(1);
    await b.sync.keep(list);
    await until('the edit on the server', async () => (await b.sync.store.outbox(list)).length === 0, 1000);
    await b.sync.settled();
  });

  test('keep, for a list with more in its log, as a shared one: a new private list with everything in it', async () => {
    const { a, b, list } = await pair();
    await createInvite(a.sync.account, list, 'Groceries', ''); // enough to make the log longer
    await b.sync.settled();
    lose(list);
    await until('the question', () => a.sync.doc(list)!.lost);
    const copy = await a.sync.keep(list);
    expect(copy).not.toBe(list);
    expect(a.sync.doc(list)).toBeUndefined();
    const c = await signIn(a.words);
    await until('the copy on a new device', () => titles(c.sync, copy).length === 1);
    expect(c.sync.doc(copy)!.name).toBe('Groceries');
  });

  test('keep, with no room for another list: refused with the limit, and the list still waits', async () => {
    const { a, list } = await pair();
    await createInvite(a.sync.account, list, 'Groceries', '');
    lose(list);
    await until('the question', () => a.sync.doc(list)!.lost);
    server.plan.listsPerAccount = 0;
    await expect(a.sync.keep(list)).rejects.toMatchObject({ code: 'list_limit' });
    expect(titles(a.sync, list)).toEqual(['milk']);
    expect(a.sync.doc(list)!.lost).toBe(true);
  });

  test('keep, while nothing can be saved: refused each time without a copy left behind, then exactly one', async () => {
    const { a, b, list } = await pair();
    await createInvite(a.sync.account, list, 'Groceries', '');
    lose(list);
    await until('the question', () => a.sync.doc(list)!.lost);
    const before = [server.groups.size, a.sync.lists().length, (await a.sync.store.lists()).length];
    const { vault } = a.sync.account.platform;
    const seal = vault.sealContent.bind(vault);
    vault.sealContent = () => Promise.reject(new Error('disk full'));
    for (let i = 0; i < 3; i++) {
      await expect(a.sync.keep(list)).rejects.toThrow('could not be saved');
      expect(a.sync.doc(list)!.lost).toBe(true);
      expect(titles(a.sync, list)).toEqual(['milk']);
      expect([server.groups.size, a.sync.lists().length, (await a.sync.store.lists()).length]).toEqual(before);
    }

    vault.sealContent = seal;
    const copy = await a.sync.keep(list);
    expect(a.sync.lists()).toHaveLength(before[1]!);
    expect(a.sync.lists()).not.toContain(list);
    expect(server.groups.size).toBe(before[0]! + 1);
    await until('the copy on the other device', () => titles(b.sync, copy).length === 1);
  });

  test('keep, when a list never shared can’t be saved: refused, and it still waits', async () => {
    const { a, b, list } = await pair();
    await b.sync.stop();
    lose(list);
    await until('the question', () => a.sync.doc(list)!.lost);
    const { vault } = a.sync.account.platform;
    const seal = vault.sealContent.bind(vault);
    vault.sealContent = () => Promise.reject(new Error('disk full'));
    await expect(a.sync.keep(list)).rejects.toThrow('disk full');
    expect(a.sync.doc(list)!.lost).toBe(true);
    vault.sealContent = seal;
    expect(await a.sync.keep(list)).toBe(list);
    expect(a.sync.doc(list)!.lost).toBe(false);
    await until('it on the server', () => server.groups.has(list));
  });

  test('delete: gone from this device only', async () => {
    const { a, b, list } = await pair();
    lose(list);
    await until('both ask', () => a.sync.doc(list)!.lost && b.sync.doc(list)!.lost);
    await a.sync.discard(list);
    expect(a.sync.doc(list)).toBeUndefined();
    expect(await a.sync.store.lists()).not.toContain(list);
    expect(titles(b.sync, list)).toEqual(['milk']);
  });
});

describe('a server that went back', () => {
  /** Both devices have five tasks; the server only the first. */
  async function back(opts: SyncOptions = {}) {
    const p = await pair(opts);
    const g = server.groups.get(p.list)!;
    const old = structuredClone(g.updates);
    for (let i = 0; i < 4; i++) {
      p.a.sync.doc(p.list)!.addTask(`t${i}`);
      await p.a.sync.settled();
    }
    await until('all on b', () => titles(p.b.sync, p.list).length === 5);
    return { ...p, g, goBack: () => ((g.updates = old), delete g.snapshot, server.drop()) };
  }

  test('gets what it lacks, once, from a device that had it', async () => {
    for (const opts of [{}, { snapshotAfter: { updates: 2, bytes: 1e9 } }]) {
      const { a, b, list, g, goBack } = await back(opts);
      goBack();
      const c = await signIn(a.words, opts);
      await until('all on a new device', () => titles(c.sync, list).length === 5);
      await Promise.all([a, b, c].map((d) => d.sync.settled()));
      const stored = g.updates.length;
      server.drop();
      await sleep(200);
      expect(g.updates).toHaveLength(stored);
      server = new MemoryServer();
    }
  });

  test('is noticed after the numbers have grown past the device’s own', async () => {
    const { a, b, list, g, goBack } = await back();
    const old = structuredClone(g.updates);
    await b.sync.stop();
    await a.sync.stop();
    goBack();
    const kept = structuredClone(old[0]!);
    // Other content now sits where b's cursor is.
    g.updates = [kept, { ...kept, seq: old.at(-1)!.seq, msg: { ...(kept.msg as object), sig: 'x'.repeat(86) } }, { ...kept, seq: old.at(-1)!.seq + 50 }];
    const again = await restarted(b.sync);
    await until('sent back', () => g.updates.length > 3);
    await again.sync.settled();
    expect(titles(again.sync, list)).toHaveLength(5);
  });

  test('cut off before the missing content is queued: it goes after the restart', async () => {
    const { b, a, list, goBack } = await back();
    await a.sync.stop();
    const { vault } = b.sync.account.platform;
    const seal = vault.sealContent.bind(vault);
    vault.sealContent = (h, l, kind, body) => (kind === 'update' ? Promise.reject(new Error('cut off')) : seal(h, l, kind, body));
    goBack();
    await until('it starts over', async () => (await b.sync.store.since(list)) === 0);
    await sleep(300);
    const again = await restarted(b.sync);
    expect(titles(again.sync, list)).toHaveLength(5);
    const c = await signIn(a.words);
    await until('all on a new device', () => titles(c.sync, list).length === 5);
  });

  test('a device from before the check, with no sig stored, takes the server’s and isn’t read again', async () => {
    const { b, list } = await pair();
    await b.sync.account.platform.storage.delete('cursor-sig', `${b.sync.account.handle}/${list}`);
    const again = await restarted(b.sync);
    await again.sync.settled();
    expect(await again.sync.store.cursorSig(list)).toBeTruthy();
    expect(again.wire.subs).toBe(2);
  });

  test('one that never matches is read again after longer and longer, not in a loop', async () => {
    const { b, g } = await back({ rereadMs: 400 });
    const stored = g.updates.length;
    b.wire.frame = (f) => (f.t === 'synced' && 'since_sig' in f ? { ...f, since_sig: 'wrong' } : f);
    b.wire.subs = 0;
    const until = Date.now() + 1500;
    let connects = 0;
    while (Date.now() < until) {
      server.drop();
      connects++;
      await sleep(100);
    }
    // Two lists per connect, and the list again at 0, 400 and 1200 ms.
    expect(b.wire.subs).toBeLessThanOrEqual(2 * (connects + 1) + 6);
    expect(g.updates).toHaveLength(stored);
    b.wire.subs = 0;
    b.wire.frame = undefined;
    await sleep(300);
    expect(b.wire.subs).toBeLessThanOrEqual(2);
  });
});

test('a large update is cut into parts that make the same document in any order', () => {
  const doc = new Y.Doc();
  const text = doc.getText('t');
  const map = doc.getMap('m');
  for (let i = 0; i < 40; i++) {
    text.insert(0, 'x'.repeat(5000));
    text.delete(10, 1000);
    map.set(`k${i % 5}`, i);
  }
  const whole = Y.encodeStateAsUpdate(doc);
  const parts = splitUpdate(whole, 20_000);
  expect(parts.length).toBeGreaterThan(5);
  expect(Math.max(...parts.map((p) => p.length))).toBeLessThan(21_000);
  for (const order of [parts, [...parts].reverse()]) {
    const copy = new Y.Doc();
    for (const p of order) Y.applyUpdate(copy, p);
    expect(Y.encodeStateAsUpdate(copy)).toEqual(whole);
  }
  expect(splitUpdate(whole, whole.length)).toEqual([whole]);
});
