import { afterEach, describe, expect, test } from 'vitest';
import { Account } from '../src/account/account.js';
import { MAX_TEXT, type ListDoc } from '../src/list/doc.js';
import type { Platform } from '../src/platform/index.js';
import { append } from '../src/sync/logs.js';
import { Sync, type SyncOptions } from '../src/sync/sync.js';
import { MemoryServer } from './platform-node/memory-server.js';
import { createMemoryPlatform } from './platform-node/memory.js';
import { NodeVault } from './platform-node/vault.js';

// What the server fails on or refuses (Sync §5): nothing typed is deleted, nothing is sent over and over, and nothing
// else waits for it. e2e/failures.test.ts does it with a real server and database.

const SERVER = 'https://runer.test';
const FIRST_MS = 20;
const FAST: SyncOptions = {
  backoff: { firstMs: 5, maxMs: 20, jitterMs: 1 },
  retry: { firstMs: FIRST_MS, maxMs: 60_000 },
  snapshotDelayMs: () => 0,
};
const SERVER_ERROR = { code: 'rate-limited', detail: 'server-error' };
const running: Sync[] = [];
let server: MemoryServer;

afterEach(async () => {
  for (const s of running.splice(0)) await s.stop();
});

async function started(account: Account): Promise<Sync> {
  const s = new Sync(account, FAST);
  running.push(s);
  await s.start();
  return s;
}

const platform = () => createMemoryPlatform({ transport: server.transport() });

async function twoDevices(): Promise<[Sync, Sync]> {
  server = new MemoryServer();
  const { account, words } = await Account.signUp(platform(), SERVER);
  return [await started(account), await started((await Account.signIn(platform(), SERVER, words.join(' ')))!)];
}

async function restarted(s: Sync): Promise<Sync> {
  await s.stop();
  const p: Platform = s.account.platform;
  const again = createMemoryPlatform({ vault: new NodeVault((p.vault as NodeVault).device), storage: p.storage, transport: server.transport() });
  return started((await Account.resume(again))[0]!);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

const titles = (d: ListDoc | undefined) => (d?.items() ?? []).map((i) => i.title).sort();
const drop = (s: Sync) => (s as unknown as { socket: { close(): void } }).socket.close();
const writes = () => server.received.filter((f) => f.t === 'update');
const connections = (s: Sync) => {
  let n = 0;
  s.connection.subscribe((c) => c === 'connecting' && n++);
  return () => n;
};

async function twoLists(a: Sync, b: Sync): Promise<[string, string]> {
  const [broken, healthy] = [await a.createList('Broken'), await a.createList('Healthy')];
  await a.settled();
  await until('both lists on the other device', () => b.doc(broken)?.name === 'Broken' && b.doc(healthy)?.name === 'Healthy');
  server.received.length = 0;
  return [broken, healthy];
}

describe('writes the server fails on', () => {
  for (const [name, answer] of [
    ['server-error', SERVER_ERROR],
    ['an older server’s bad-request without a detail', { code: 'bad-request' }],
  ] as const) {
    test(`${name}: kept, tried ever less often on the same connection, and the other list carries on`, async () => {
      const [a, b] = await twoDevices();
      const [broken, healthy] = await twoLists(a, b);
      const reconnects = connections(a);
      const tries: number[] = [];
      server.trouble = (f, list) => (f.t === 'update' && list === broken ? (tries.push(Date.now()), answer) : undefined);
      // More than fit in flight at once (20), so they would fill it.
      for (let i = 0; i < 50; i++) {
        a.doc(broken)!.addTask(`b${i}`);
        await sleep(0);
      }
      a.doc(healthy)!.addTask('milk');
      await until('the healthy list', () => titles(b.doc(healthy)).includes('milk'), 1000);

      await sleep(FIRST_MS * 40);
      expect(reconnects()).toBe(0);
      // At most what was in flight, then two writes a try: 20, 40, 80, 160, 320 ms.
      expect(tries.length).toBeLessThan(20 + 2 * 6);
      const gaps = tries.slice(1).map((t, i) => t - tries[i]!).filter((g) => g > FIRST_MS / 2);
      expect(gaps.at(-1)!).toBeGreaterThan(gaps[0]! * 2);
      expect((await a.store.outbox(broken)).length).toBe(50);

      server.trouble = undefined;
      await until('every edit on the other device', () => titles(b.doc(broken)).length === 50);
      await a.settled();
      expect(await a.store.outbox()).toEqual([]);
    });
  }

  test('one write that always fails holds back neither its list nor another, nor later edits', async () => {
    const [a, b] = await twoDevices();
    const [broken, healthy] = await twoLists(a, b);
    a.doc(broken)!.addTask('poison');
    let poison: unknown;
    server.trouble = (f, list) => {
      if (f.t !== 'update' || list !== broken) return undefined;
      poison ??= f.ct;
      return f.ct === poison ? SERVER_ERROR : undefined;
    };
    await until('the first failure', () => poison !== undefined);
    for (let i = 0; i < 5; i++) {
      a.doc(broken)!.addTask(`same ${i}`);
      a.doc(healthy)!.addTask(`other ${i}`);
      await sleep(5);
    }
    await until('the healthy list', () => titles(b.doc(healthy)).length === 5);
    await until('only the poison left', async () => (await a.store.outbox()).length === 1);
    a.doc(broken)!.addTask('late');
    await sleep(FIRST_MS * 2);
    expect(await a.store.outbox()).toHaveLength(1);
    await sleep(FIRST_MS * 20);
    expect(writes().filter((f) => f.ct === poison).length).toBeLessThan(8);

    server.trouble = undefined;
    await until('all of it', () => titles(b.doc(broken)).length === 7);
  });

  test('a list that keeps failing doesn’t hold up `settled`, and says so until it works again', async () => {
    const [a, b] = await twoDevices();
    const [broken] = await twoLists(a, b);
    server.trouble = (f, list) => (f.t === 'update' && list === broken ? SERVER_ERROR : undefined);
    a.doc(broken)!.addTask('milk');
    expect(a.doc(broken)!.unsynced).toBe(false);
    await a.settled(2000);
    await until('the line', () => a.doc(broken)!.unsynced);
    expect(a.doc(broken)!.snapshot(broken).unsynced).toBe(true);
    expect(a.doc(broken)!.addTask('still editable')).not.toBe('');

    server.trouble = undefined;
    drop(a); // a new connection tries at once
    await until('synced', () => !a.doc(broken)!.unsynced && titles(b.doc(broken)).length === 2);
  });

  test('a restart in the middle keeps the edits and sends them once it works', async () => {
    const [a, b] = await twoDevices();
    const [broken] = await twoLists(a, b);
    server.trouble = (f, list) => (f.t === 'update' && list === broken ? SERVER_ERROR : undefined);
    for (const t of ['one', 'two', 'three']) {
      a.doc(broken)!.addTask(t);
      await sleep(1);
    }
    await until('a failure', () => writes().length > 0);
    const again = await restarted(a);
    expect(titles(again.doc(broken))).toEqual(['one', 'three', 'two']);
    server.trouble = undefined;
    await until('the other device', () => titles(b.doc(broken)).length === 3);
  });
});

test('an unexpected error in one save: later edits in that list and another are saved and sent, and `stop` works', async () => {
  const [a, b] = await twoDevices();
  const [broken, healthy] = await twoLists(a, b);
  const inner = a as unknown as { seal(r: unknown): Promise<void> };
  const seal = inner.seal;
  let failed = false;
  inner.seal = async function (r) {
    inner.seal = seal;
    await seal.call(a, r);
    failed = true;
    throw new Error('unexpected');
  };
  a.doc(broken)!.addTask('first');
  await until('the error', () => failed);
  a.doc(broken)!.addTask('second');
  a.doc(healthy)!.addTask('milk');
  await until('all of it', () => titles(b.doc(broken)).length === 2 && titles(b.doc(healthy)).length === 1);
  await a.stop();
});

describe('writes the server refuses for good', () => {
  for (const answer of [{ code: 'too-large', detail: 'update exceeds size limit' }, { code: 'bad-request', detail: 'malformed header' }]) {
    test(`${answer.code}: kept over a restart, shown, never sent again, and later edits go`, async () => {
      const [a, b] = await twoDevices();
      const [list, healthy] = await twoLists(a, b);
      let refused: unknown;
      server.trouble = (f, l) => {
        if (f.t !== 'update' || l !== list) return undefined;
        refused ??= f.ct;
        return f.ct === refused ? answer : undefined;
      };
      a.doc(list)!.addTask('refused');
      await until('the line', () => a.doc(list)!.unsynced);
      await a.settled(1000);
      a.doc(list)!.addTask('later');
      a.doc(healthy)!.addTask('milk');
      await until('the other list', () => titles(b.doc(healthy)).includes('milk'));
      await until('the later edit on the server', async () => (await a.store.outbox()).length === 1);

      for (let i = 0; i < 3; i++) {
        drop(a);
        await until('offline', () => value(a) !== 'online');
        await until('back', () => value(a) === 'online');
        await a.settled(1000);
      }
      const again = await restarted(a);
      expect(titles(again.doc(list))).toEqual(['later', 'refused']);
      expect(again.doc(list)!.unsynced).toBe(true);
      await again.settled(1000);
      expect(writes().filter((f) => f.ct === refused)).toHaveLength(1);

      // A new epoch re-seals what waits, but not this one.
      await append(again.account, list, () => again.account.platform.vault.rotate(again.account.handle, list));
      again.doc(list)!.addTask('new epoch');
      await again.settled(2000);
      expect((await again.store.outbox(list)).map((i) => i.refused)).toEqual([answer.code]);

      // With the list, its outbox goes.
      await again.deleteList(list);
      expect(await again.store.outbox()).toEqual([]);
    });
  }
});

function value(s: Sync): string {
  let v = '';
  s.connection.subscribe((x) => (v = x))();
  return v;
}

describe('a `sub` the server refuses or fails on', () => {
  test('refused for its rate: the lists go again together, on the same connection', async () => {
    const [a] = await twoDevices();
    const reconnects = connections(a);
    // Like the real server: 10 at once, then one more every now and then.
    let budget = 10;
    const refill = setInterval(() => (budget = Math.min(10, budget + 1)), 25);
    server.trouble = (f, list) => (f.t === 'sub' && list === undefined && budget-- <= 0 ? (budget++, { code: 'rate-limited' }) : undefined);
    const lists = await Promise.all(Array.from({ length: 30 }, (_, i) => a.createList(`L${i}`)));
    await until('every list', () => lists.every((l) => a.hasContent(l)));
    clearInterval(refill);
    expect(server.received.filter((f) => f.t === 'sub').length).toBeLessThan(60);
    expect(reconnects()).toBe(0);
  });

  test('failed for one list: only that one waits, ever longer, and catches up when it works', async () => {
    const [a, b] = await twoDevices();
    const [broken, healthy] = await twoLists(a, b);
    await b.stop();
    a.doc(broken)!.addTask('missed');
    await a.settled();
    const tries: number[] = [];
    server.trouble = (f, list) => (f.t === 'sub' && list === broken ? (tries.push(Date.now()), SERVER_ERROR) : undefined);
    const c = await restarted(b);
    a.doc(healthy)!.addTask('milk');
    await until('the healthy list', () => titles(c.doc(healthy)).includes('milk'));
    await sleep(FIRST_MS * 20);
    expect(tries.length).toBeGreaterThan(2);
    expect(tries.length).toBeLessThan(8);
    await c.settled(1000); // a background wake isn't held up
    server.trouble = undefined;
    await until('the list', () => titles(c.doc(broken)).includes('missed'));
  });
});

describe('the text limit', () => {
  test('one edit that adds more is refused and changes nothing; at the limit, title and description arrive and move', async () => {
    const [a, b] = await twoDevices();
    const [list, other] = await twoLists(a, b);
    const d = a.doc(list)!;
    const id = d.addTask('task');
    const over = '漢'.repeat(MAX_TEXT + 1);
    for (const f of [() => d.addTask(over), () => d.addNote(over), () => d.addTask('x', { body: over }), () => d.setTitle(id, over), () => d.setBody(id, over), () => d.setName(over)]) {
      expect(f).toThrow(expect.objectContaining({ code: 'too-long' }));
    }
    expect(titles(d)).toEqual(['task']);
    d.setBody(id, over.slice(1));
    d.setTitle(id, over.slice(1));
    a.doc(other)!.importItem(id, d.exportItem(id)!);
    await a.settled();
    await until('both on the other device', () => [list, other].every((l) => b.doc(l)!.item(id)?.body?.length === MAX_TEXT && b.doc(l)!.item(id)!.title.length === MAX_TEXT));
    expect(Math.max(...writes().map((f) => JSON.stringify(f).length))).toBeLessThan(512 * 1024);
  });
});
