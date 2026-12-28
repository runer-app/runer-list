import { afterEach, beforeEach, expect, test } from 'vitest';
import { Account } from '../src/account/account.js';
import type { Transport } from '../src/platform/index.js';
import { Sync } from '../src/sync/sync.js';
import { MemoryServer } from './platform-node/memory-server.js';
import { createMemoryPlatform } from './platform-node/memory.js';

// What a sign-out would lose (`Sync.unsent`), and the wait for what can still go out.

const LIMIT_MS = 300;
const running: Sync[] = [];
let server: MemoryServer;
/** Nothing comes back any more: updates are swallowed and requests hang, while the socket stays up. */
let hanging: boolean;
const hung: (() => void)[] = [];

beforeEach(() => {
  server = new MemoryServer();
  hanging = false;
});
afterEach(async () => {
  hanging = false;
  for (const fail of hung.splice(0)) fail();
  for (const s of running.splice(0)) await s.stop();
});

async function device(): Promise<{ sync: Sync; list: string }> {
  const inner = server.transport();
  const transport: Transport = {
    request: (m, p, b) => (hanging ? new Promise((_, no) => hung.push(() => no(new Error('timed out')))) : inner.request(m, p, b)),
    async openSocket(path) {
      const s = await inner.openSocket(path);
      return { send: (f) => void (hanging || s.send(f)), onMessage: (cb) => s.onMessage(cb), onClose: (cb) => s.onClose(cb), close: () => s.close() };
    },
  };
  const { account } = await Account.signUp(createMemoryPlatform({ transport }), 'https://runer.test');
  const sync = new Sync(account, {
    backoff: { firstMs: 5, maxMs: 20, jitterMs: 1 },
    retry: { firstMs: 20, maxMs: 60_000 },
    snapshotDelayMs: () => 0,
    unsentMs: LIMIT_MS,
  });
  running.push(sync);
  await sync.start();
  const list = await sync.createList('Groceries');
  sync.doc(list)!.addTask('milk');
  await sync.settled();
  return { sync, list };
}

/** The answer, how long it took, and whether it waited for something to go out. */
async function ask(sync: Sync) {
  let waited = false;
  const from = Date.now();
  const left = await sync.unsent(() => (waited = true));
  return { left, waited, ms: Date.now() - from };
}

async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 5000;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function goOffline(sync: Sync): Promise<void> {
  server.offline = true;
  server.drop();
  await until('offline', () => {
    let state = '';
    sync.connection.subscribe((s) => (state = s))();
    return state === 'offline';
  });
}

test('everything synced: nothing, and no wait', async () => {
  const { sync } = await device();
  expect(await ask(sync)).toMatchObject({ left: null, waited: false });
});

test('online, edits on their way go out first', async () => {
  const { sync, list } = await device();
  sync.doc(list)!.addTask('bread');
  expect(await ask(sync)).toMatchObject({ left: null, waited: true });
  expect(await sync.store.outbox()).toEqual([]);
});

test('offline: an edit counts, also in the same tick, and a new list counts as a list', async () => {
  const { sync, list } = await device();
  await goOffline(sync);
  sync.doc(list)!.addTask('bread');
  expect((await ask(sync)).left).toBe('edits');
  await until('the outbox', async () => (await sync.store.outbox()).length === 1);
  expect((await ask(sync)).left).toBe('edits');
  await sync.createList('Trip');
  expect((await ask(sync)).left).toBe('lists');
});

test('an edit that can’t be sealed counts', async () => {
  const { sync, list } = await device();
  sync.account.platform.vault.sealContent = () => Promise.reject(new Error('no'));
  sync.doc(list)!.addTask('bread');
  expect((await ask(sync)).left).toBe('edits');
  expect(await sync.store.outbox()).toEqual([]);
});

test('an edit the server refused counts, without a wait', async () => {
  const { sync, list } = await device();
  server.trouble = (f) => (f.t === 'update' ? { code: 'too-large' } : undefined);
  sync.doc(list)!.addTask('bread');
  await until('the refusal', async () => (await sync.store.outbox()).some((i) => i.refused !== undefined));
  expect(await ask(sync)).toMatchObject({ left: 'edits', waited: false });
});

test('a list the server lost, and one it has no room for, count without a wait', async () => {
  const { sync, list } = await device();
  const g = server.groups.get(list)!;
  server.groups.delete(list);
  server.drop();
  await until('the question', () => sync.doc(list)!.lost);
  await sync.settled();
  expect(await ask(sync)).toMatchObject({ left: 'lists', waited: false });
  server.groups.set(list, g);
  server.drop();
  await until('the list back', () => !sync.doc(list)!.lost);
  await sync.settled();
  expect((await ask(sync)).left).toBeNull();

  await goOffline(sync);
  const trip = await sync.createList('Trip');
  server.plan.listsPerAccount = 1;
  server.offline = false;
  await until('no room', () => sync.doc(trip)!.noRoom);
  expect(await ask(sync)).toMatchObject({ left: 'lists', waited: false });
});

test('a server that hangs holds the answer up no longer than the limit', async () => {
  const { sync, list } = await device();
  hanging = true;
  void sync.createList('Trip'); // its request blocks the queue
  sync.doc(list)!.addTask('bread');
  await until('the new list', () => sync.lists().length === 3);
  const { left, waited, ms } = await ask(sync);
  expect({ left, waited }).toEqual({ left: 'lists', waited: true });
  expect(ms).toBeGreaterThanOrEqual(LIMIT_MS);
  expect(ms).toBeLessThan(LIMIT_MS + 500);
});
