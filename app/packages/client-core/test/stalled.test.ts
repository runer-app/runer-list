import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Account } from '../src/account/account.js';
import type { HttpResponse, LocalStore, Platform, Socket, Transport } from '../src/platform/index.js';
import { VaultError } from '../src/platform/vault.js';
import { append } from '../src/sync/logs.js';
import { Sync, type SyncOptions } from '../src/sync/sync.js';
import { MemoryServer } from './platform-node/memory-server.js';
import { createMemoryPlatform } from './platform-node/memory.js';
import { NodeVault } from './platform-node/vault.js';

// Requests that hang or fail while the socket works: edits still reach the disk, what couldn't be opened is opened
// later, and nothing is tried in a tight loop. With COUNTS=1 each case prints what it did.

const SERVER = 'https://runer.test';
const FIRST_MS = 20;
const FAST: SyncOptions = {
  backoff: { firstMs: 5, maxMs: 20, jitterMs: 1 },
  retry: { firstMs: FIRST_MS, maxMs: 60_000 },
  snapshotDelayMs: () => 0,
};
const running: Sync[] = [];
let server: MemoryServer;

beforeEach(() => void (server = new MemoryServer()));

/** A device's connection: requests can be answered falsely, fail or hang, and what goes through is counted. */
class Wire implements Transport {
  /** Before a request goes out: throw to fail it, never resolve to hang it. */
  before: ((method: string, path: string) => Promise<void> | void) | undefined;
  answer: ((path: string, r: HttpResponse) => HttpResponse) | undefined;
  requests: { path: string; at: number }[] = [];
  connects = 0;
  snapshots = 0;
  private readonly inner = server.transport();
  async request(method: string, path: string, body?: unknown) {
    this.requests.push({ path, at: Date.now() });
    await this.before?.(method, path);
    const r = await this.inner.request(method, path, body);
    return this.answer?.(path, r) ?? r;
  }
  async openSocket(path: string): Promise<Socket> {
    this.connects++;
    const s = await this.inner.openSocket(path);
    return {
      send: (f) => {
        if ((f as { t: string }).t === 'snapshot') this.snapshots++;
        s.send(f);
      },
      onMessage: (cb) => s.onMessage(cb),
      onClose: (cb) => s.onClose(cb),
      close: () => s.close(),
    };
  }
  logTries(list: string): number[] {
    return this.requests.filter((r) => r.path.startsWith(`/v1/groups/${list}/log`)).map((r) => r.at);
  }
}

type Device = { sync: Sync; wire: Wire; writes: { n: number }; platform: Platform };

/** Counts the transactions and single writes that reach the store. */
function counting(storage: LocalStore, writes: { n: number }): void {
  let inTx = false;
  for (const m of ['tx', 'put', 'delete'] as const) {
    const real = (storage[m] as (...a: unknown[]) => Promise<unknown>).bind(storage);
    (storage as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => {
      if (!inTx) writes.n++;
      if (m !== 'tx') return real(...a);
      inTx = true;
      return real(...a).finally(() => (inTx = false));
    };
  }
}

async function device(platform: Platform, wire: Wire, account: Account, opts: SyncOptions = {}): Promise<Device> {
  const writes = { n: 0 };
  counting(platform.storage, writes);
  const sync = new Sync(account, { ...FAST, ...opts });
  running.push(sync);
  await sync.start();
  return { sync, wire, writes, platform };
}

async function twoDevices(opts: SyncOptions = {}): Promise<[Device, Device]> {
  const [w1, w2] = [new Wire(), new Wire()];
  const [p1, p2] = [createMemoryPlatform({ transport: w1 }), createMemoryPlatform({ transport: w2 })];
  const { account, words } = await Account.signUp(p1, SERVER);
  return [await device(p1, w1, account, opts), await device(p2, w2, (await Account.signIn(p2, SERVER, words.join(' ')))!, opts)];
}

/** The app opened again on the same device; the old one isn't given the chance to finish anything. */
async function reopened(d: Device, before?: Wire['before'], opts: SyncOptions = {}): Promise<Device> {
  const wire = new Wire();
  wire.before = before;
  const p = createMemoryPlatform({ vault: new NodeVault((d.platform.vault as NodeVault).device), storage: d.platform.storage, transport: wire });
  return device(p, wire, (await Account.resume(p))[0]!, opts);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

const titles = (d: Device, list: string) => (d.sync.doc(list)?.items() ?? []).map((i) => i.title).sort();
const rotate = (d: Device, list: string) => append(d.sync.account, list, () => d.sync.account.platform.vault.rotate(d.sync.account.handle, list));

async function twoLists(a: Device, b: Device): Promise<[string, string]> {
  const lists: [string, string] = [await a.sync.createList('Broken'), await a.sync.createList('Healthy')];
  a.sync.doc(lists[0])!.addTask('first');
  await a.sync.settled();
  await until('both lists on the other device', () => titles(b, lists[0]).length === 1 && b.sync.doc(lists[1])?.name === 'Healthy');
  await b.sync.settled();
  return lists;
}

/** What `d` does in `ms`, for the comparison. */
async function count(name: string, d: Device, list: string, ms: number): Promise<{ log: number; requests: number; connects: number; writes: number }> {
  const at = { log: d.wire.logTries(list).length, requests: d.wire.requests.length, connects: d.wire.connects, writes: d.writes.n };
  await sleep(ms);
  const n = {
    log: d.wire.logTries(list).length - at.log,
    requests: d.wire.requests.length - at.requests,
    connects: d.wire.connects - at.connects,
    writes: d.writes.n - at.writes,
  };
  if (process.env.COUNTS) console.log(`COUNTS ${name}: ${JSON.stringify(n)}`);
  return n;
}

const failLog = (list: string) => (_m: string, path: string) => {
  if (path.startsWith(`/v1/groups/${list}/log`)) throw new Error('network');
};
const hung: (() => void)[] = [];
/** Hangs what `match` picks, until the test is over. */
const hanging = (match: (path: string) => boolean) => (_m: string, path: string) =>
  match(path) ? new Promise<void>((_, reject) => hung.push(() => reject(new Error('timeout')))) : undefined;
afterEach(async () => {
  for (const d of running) void d.stop();
  for (const end of hung.splice(0)) end();
  await Promise.all(running.splice(0).map((s) => Promise.race([s.stop(), sleep(500)])));
});

/** Sealing fails while `on`. */
function unsealable(d: Device): { on: boolean; tries: number } {
  const { vault } = d.sync.account.platform;
  const real = vault.sealContent.bind(vault);
  const c = { on: true, tries: 0 };
  vault.sealContent = (...x) => (c.on ? (c.tries++, Promise.reject(new Error('no key for the current epoch'))) : real(...x));
  return c;
}

describe('a request that hangs', () => {
  test('edits reach the disk all the same, and are there after the app is closed and opened', async () => {
    const [a, b] = await twoDevices();
    const [broken, healthy] = await twoLists(a, b);
    b.wire.before = hanging(() => true);
    await rotate(a, broken); // b refreshes its logs, and gets no answer
    await until('the request', () => hung.length > 0);
    b.sync.doc(healthy)!.addTask('typed');
    await until('the edit on disk', async () => (await b.sync.store.outbox(healthy)).length === 1, 500);
    await until('the edit on the other device', () => titles(a, healthy).includes('typed'), 500);
    const n = await count('request hangs, 1.5 s', b, broken, 1500);
    expect(n.requests).toBe(0);

    b.sync.doc(broken)!.addTask('typed too');
    await until('on disk', async () => (await b.sync.store.outbox(broken)).length === 1, 500);
    const again = await reopened(b, () => Promise.reject(new Error('offline')));
    expect(titles(again, broken)).toEqual(['first', 'typed too']);
    expect(titles(again, healthy)).toEqual(['typed']);
  });

  test('a log that hangs while it is tried again holds up no other list', async () => {
    const [a, b] = await twoDevices();
    const [broken, healthy] = await twoLists(a, b);
    b.wire.before = failLog(broken);
    await rotate(a, broken);
    a.sync.doc(broken)!.addTask('missed');
    await until('a failed fetch', () => b.wire.logTries(broken).length > 1);
    b.wire.before = hanging((p) => p.startsWith(`/v1/groups/${broken}/log`));
    await until('a hanging fetch', () => hung.length > 0);
    a.sync.doc(healthy)!.addTask('milk');
    await until('the healthy list', () => titles(b, healthy).includes('milk'), 500);
  });
});

describe('a log that can’t be fetched', () => {
  test('live edits wait on disk and appear once it can, with ever fewer tries and other lists carrying on', async () => {
    const [a, b] = await twoDevices();
    const [broken, healthy] = await twoLists(a, b);
    b.wire.before = failLog(broken);
    await rotate(a, broken);
    const counted = count('log fails, 20 live edits, 1.5 s', b, broken, 1500);
    for (let i = 0; i < 20; i++) {
      a.sync.doc(broken)!.addTask(`t${i}`);
      await sleep(20);
    }
    a.sync.doc(healthy)!.addTask('milk');
    await until('the healthy list', () => titles(b, healthy).includes('milk'), 500);
    const n = await counted;
    // The refresh, the first edit, then 20, 40, 80 … ms: 7 tries take 2.5 s.
    expect(n.log).toBeLessThan(11);
    expect(n.connects).toBe(0);
    const quiet = await count('log fails, then nothing happens, 1.5 s', b, broken, 1500);
    expect(quiet.log).toBeLessThan(3);
    expect(quiet.writes).toBe(0);
    const at = b.wire.logTries(broken);
    expect(at.at(-1)! - at.at(-2)!).toBeGreaterThan(FIRST_MS * 10);
    expect(titles(b, broken)).toEqual(['first']);

    b.wire.before = undefined;
    await until('all of it', () => titles(b, broken).length === 21);
    await b.sync.settled();
    expect(b.sync.account.warnings.value).toEqual([]);
  }, 20_000);

  test('what a catch-up brought waits on disk, also over a restart, and isn’t downloaded twice', async () => {
    const [a, b] = await twoDevices();
    const [broken] = await twoLists(a, b);
    await b.sync.stop();
    await rotate(a, broken);
    a.sync.doc(broken)!.addTask('second');
    await a.sync.settled();

    const c = await reopened(b, failLog(broken));
    await until('a failed try', () => c.wire.logTries(broken).length > 1);
    await c.sync.stop();
    expect(titles(c, broken)).toEqual(['first']);
    const { since } = await c.sync.store.load(broken);

    const d = await reopened(c, failLog(broken));
    await until('failed tries', () => d.wire.logTries(broken).length > 3);
    expect(titles(d, broken)).toEqual(['first']);
    server.received.length = 0;
    d.wire.before = undefined;
    await until('the missed edit', () => titles(d, broken).length === 2);
    expect(server.received.filter((f) => f.t === 'sub')).toEqual([]);
    expect((await d.sync.store.load(broken)).since).toBe(since);
  });

  test('no snapshot while something is unopened; one goes once it is open', async () => {
    const opts = { snapshotAfter: { updates: 3, bytes: 1 << 30 } };
    const [a, b] = await twoDevices(opts);
    const [broken] = await twoLists(a, b);
    await a.sync.stop();
    const quiet = await reopened(a, undefined, { snapshotAfter: { updates: 1000, bytes: 1 << 30 } });
    b.wire.before = failLog(broken);
    await rotate(quiet, broken);
    for (let i = 0; i < 5; i++) {
      quiet.sync.doc(broken)!.addTask(`t${i}`);
      await quiet.sync.settled();
    }
    await sleep(100);
    expect(titles(b, broken)).toEqual(['first']);
    expect(b.wire.snapshots).toBe(0);
    b.wire.before = undefined;
    await until('all of it', () => titles(b, broken).length === 6);
    await until('the snapshot', () => server.groups.get(broken)!.snapshot !== undefined);
    const words = await b.platform.vault.showWords(b.sync.account.handle);
    const wire = new Wire();
    const p = createMemoryPlatform({ transport: wire });
    const c = await device(p, wire, (await Account.signIn(p, SERVER, words.join(' ')))!);
    await until('everything on a new device', () => titles(c, broken).length === 6);
  });

  test('an edit made here meanwhile is sealed again under the new key, once', async () => {
    const [a, b] = await twoDevices();
    const [broken] = await twoLists(a, b);
    b.wire.before = failLog(broken);
    await rotate(a, broken);
    await until('a failed fetch', () => b.wire.logTries(broken).length > 0);
    b.sync.doc(broken)!.addTask('under the old key');
    await sleep(200);
    expect(await b.sync.store.outbox(broken)).toHaveLength(1);
    expect(server.received.filter((f) => f.t === 'update').length).toBeLessThan(6);
    b.wire.before = undefined;
    await until('the edit on the other device', () => titles(a, broken).includes('under the old key'));
    await b.sync.settled();
    expect(await b.sync.store.outbox()).toEqual([]);
  });

  test('an edit citing a log entry we can’t fetch isn’t shown without its warning', async () => {
    const [a, b] = await twoDevices();
    const [broken] = await twoLists(a, b);
    b.wire.before = failLog(broken);
    // a holds an entry the server doesn't have: to b, another history.
    const { vault } = a.sync.account.platform;
    const { entry } = await vault.createInvite(a.sync.account.handle, broken, Date.now() + 60_000, 'Broken', 'A');
    await vault.applyLog(a.sync.account.handle, broken, [entry]);
    a.sync.doc(broken)!.addTask('from the other history');
    await until('failed tries', () => b.wire.logTries(broken).length > 3);
    expect(titles(b, broken)).toEqual(['first']);
    expect(b.sync.account.warnings.value).toEqual([]);
    b.wire.before = undefined;
    await until('the edit', () => titles(b, broken).length === 2);
    expect(b.sync.account.warnings.value).toMatchObject([{ kind: 'log-fork', list: broken }]);
  });

  test('a connection that keeps dropping adds no tries of its own at each connect', async () => {
    const [a, b] = await twoDevices();
    const [broken] = await twoLists(a, b);
    b.wire.before = failLog(broken);
    await rotate(a, broken);
    a.sync.doc(broken)!.addTask('missed');
    await sleep(50);
    const drops = setInterval(() => server.drop(), 100);
    const n = await count('log fails, connection drops every 0.1 s, 1.5 s', b, broken, 1500);
    clearInterval(drops);
    // Three refreshes a connect, as `group` frames come in, and the few tries with growing waits. An extra fetch at
    // each connect would make it four or more.
    expect(n.log).toBeLessThan(4 * n.connects);
    b.wire.before = undefined;
    await until('the missed edit', () => titles(b, broken).includes('missed'));
  }, 20_000);

  test('a list read again after the server went back still gives the server what it lacks', async () => {
    const [a, b] = await twoDevices({ rereadMs: 50 });
    const [broken] = await twoLists(a, b);
    a.sync.doc(broken)!.addTask('lost by the server');
    await until('it on b', () => titles(b, broken).length === 2);
    await a.sync.stop();
    await b.sync.stop();
    server.groups.get(broken)!.updates.pop();
    // Someone goes on under a new key, which b can't fetch.
    const p = createMemoryPlatform({ transport: server.transport() });
    const words = await a.platform.vault.showWords(a.sync.account.handle);
    const c = await device(p, new Wire(), (await Account.signIn(p, SERVER, words.join(' ')))!);
    await until('the list on c', () => titles(c, broken).length === 1);
    await rotate(c, broken);
    c.sync.doc(broken)!.addTask('new');
    await c.sync.settled();

    const d = await reopened(b, failLog(broken), { rereadMs: 50 });
    await until('failed tries', () => d.wire.logTries(broken).length > 3);
    c.sync.doc(broken)!.addTask('newer');
    await sleep(50);
    expect((await d.sync.store.load(broken)).since).toBe(0);
    await d.sync.stop();
    const e = await reopened(d, undefined, { rereadMs: 50 });
    const all = ['first', 'lost by the server', 'new', 'newer'];
    await until('all of it here', () => titles(e, broken).join() === all.join());
    await until('all of it there', () => titles(c, broken).join() === all.join());
    await e.sync.settled();
    expect((await e.sync.store.load(broken)).since).toBeGreaterThan(0);
  });

  test('a log from a newer app is fetched once, and the list’s edits wait on disk', async () => {
    const [a, b] = await twoDevices();
    const [broken] = await twoLists(a, b);
    const { vault } = b.sync.account.platform;
    const real = vault.applyLog.bind(vault);
    vault.applyLog = (h, l, e) => (l === broken ? Promise.reject(new VaultError('Unsupported', 'newer')) : real(h, l, e));
    const counted = count('newer log, 20 live edits, 1.5 s', b, broken, 1500);
    await rotate(a, broken);
    for (let i = 0; i < 20; i++) {
      a.sync.doc(broken)!.addTask(`t${i}`);
      await sleep(20);
    }
    expect((await counted).log).toBe(1);
    await b.sync.settled(1000); // a background wake isn't held up
    // The updated app reads it: nothing was lost.
    await b.sync.stop();
    const c = await reopened(b);
    await until('all of it', () => titles(c, broken).length === 21);
  }, 20_000);

  test('content rejected with the log up to date is final: no more tries, and snapshots go on', async () => {
    const opts = { snapshotAfter: { updates: 3, bytes: 1 << 30 } };
    const [a, b] = await twoDevices(opts);
    const [broken] = await twoLists(a, b);
    await a.sync.stop();
    // By the vault of another account, which was never a member.
    const p = createMemoryPlatform({ transport: server.transport() });
    const { account: eve } = await Account.signUp(p, SERVER);
    const { header, ...rest } = await p.vault.sealContent(eve.handle, eve.inbox, 'update', new Uint8Array([0, 0]));
    const forged = Buffer.from(JSON.stringify({ ...(JSON.parse(Buffer.from(header).toString()) as object), list: broken }));
    const b64 = (x: Uint8Array) => Buffer.from(x).toString('base64url');
    const msg = { header: b64(forged), nonce: b64(rest.nonce), ct: b64(rest.ct), sig: b64(rest.sig) };
    const seq = server.groups.get(broken)!.updates.at(-1)!.seq + 0.5;
    server.groups.get(broken)!.updates.push({ seq, msg });
    for (const s of server.sockets) if (s.subs.has(broken)) s.push({ t: 'update', list: broken, seq, msg });
    const n = await count('content nobody can open, 1.5 s', b, broken, 1500);
    expect(n.log).toBe(1);
    for (let i = 0; i < 5; i++) {
      b.sync.doc(broken)!.addTask(`t${i}`);
      await b.sync.settled();
    }
    await until('a snapshot', () => server.groups.get(broken)!.snapshot !== undefined);
  }, 20_000);
});

describe('an edit that can’t be sealed', () => {
  test('stays, is tried ever less often, and goes with the later ones once it can', async () => {
    const [a, b] = await twoDevices();
    const [broken, healthy] = await twoLists(a, b);
    const seal = unsealable(b);
    b.sync.doc(broken)!.addTask('one');
    await count('sealing fails, 1.5 s', b, broken, 1500);
    if (process.env.COUNTS) console.log(`COUNTS seal tries: ${seal.tries}`);
    expect(seal.tries).toBeGreaterThan(3);
    expect(seal.tries).toBeLessThan(10);
    b.sync.doc(broken)!.addTask('two');
    seal.on = false;
    b.sync.doc(healthy)!.addTask('milk');
    await until('all of it', () => titles(a, broken).length === 3 && titles(a, healthy).length === 1);
    await b.sync.settled();
  }, 20_000);

  test('goes at once when a new key arrives', async () => {
    const [a, b] = await twoDevices();
    const [broken] = await twoLists(a, b);
    const seal = unsealable(b);
    b.sync.doc(broken)!.addTask('waits for a key');
    await until('long waits', () => seal.tries >= 6); // the next is over 600 ms away
    seal.on = false;
    await rotate(a, broken);
    await until('the edit', () => titles(a, broken).includes('waits for a key'), 300);
  });

  test('for a list deleted meanwhile leaves nothing behind', async () => {
    const [a, b] = await twoDevices();
    const [list] = await twoLists(a, b);
    a.sync.doc(list)!.addTask('last');
    await a.sync.discard(list);
    await sleep(20);
    expect(await a.sync.store.outbox()).toEqual([]);
    expect(await a.sync.store.lists()).not.toContain(list);
  });
});
